// Copyright 2020-2025 SubQuery Pte Ltd authors & contributors
// SPDX-License-Identifier: GPL-3.0

import { EventEmitter2 } from '@nestjs/event-emitter';
import { assertIsAddress } from '@solana/addresses';
import {
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_SLOT_SKIPPED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED,
} from '@solana/errors';
import { createSolanaRpc, Rpc } from '@solana/rpc';
import { SolanaRpcApi } from '@solana/rpc-api';
import {
  backoffRetry,
  BlockUnavailableError,
  delay,
  getLogger,
  Header,
  IBlock,
} from '@subql/node-core';
import { SolanaBlock, ISolanaEndpointConfig } from '@subql/types-solana';
import {
  formatBlockUtil,
  solanaBlockToHeader,
  transformBlock,
} from './block.solana';
import { SolanaDecoder } from './decoder';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { version: packageVersion } = require('../../package.json');

const logger = getLogger('api.ethereum');

export type SolanaSafeApi = undefined;

const REQUEST_TIMEOUT = 30_000;
// Keep block discovery and fetching aligned with createSolanaRpc's default commitment.
const BLOCK_COMMITMENT = 'confirmed' as const;
// Do not retain a negative availability result forever near the chain head.
const SLOT_AVAILABILITY_CACHE_TTL = 5_000;

type SlotAvailabilityCacheEntry = {
  availability: SlotAvailability;
  expiresAt: number;
};

type SlotAvailability = {
  availableSlots: Set<number>;
  /**
   * getBlocks only tells us that omitted slots are skipped up to the last
   * returned slot. Slots after it may have been produced since the RPC
   * snapshot (or may not have been produced yet), so they must be verified
   * with getBlock instead of being treated as skipped.
   */
  highestAvailableSlot?: number;
};

// Solana doesn't produce a block for every slot. For a skipped slot the RPC throws rather than returning null.
// BLOCK_NOT_AVAILABLE (block not yet rooted on this node) is intentionally not treated as a skip here, since
// it's often just this endpoint lagging behind and not a confirmed skip.
// LONG_TERM_STORAGE_SLOT_SKIPPED fires once a slot falls outside an RPC's local blockstore retention window and
// its archival (e.g. bigtable) lookup returns not-found. This is ambiguous in general (could be a genuine
// archival gap), but in practice recently-skipped slots commonly surface this way, so it's treated as a skip
// unless disabled via the network-level config. This isn't endpoint-specific (it's about how to interpret an
// RPC response, not the endpoint itself), so it applies uniformly across every endpoint in the pool.
function isSkippedSlotError(
  e: unknown,
  treatLongTermStorageSkipAsSkipped: boolean,
): boolean {
  if (isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED)) {
    return true;
  }
  return (
    treatLongTermStorageSkipAsSkipped &&
    isSolanaError(
      e,
      SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_SLOT_SKIPPED,
    )
  );
}

export class SolanaApi {
  #client: Rpc<SolanaRpcApi>;

  // This is used within the sandbox when HTTP is used
  #genesisBlockHash: string;
  #requestTimeout: number;
  #treatLongTermStorageSkipAsSkipped: boolean;
  #availabilityBatchSize: number;
  #slotAvailabilityCache = new Map<number, SlotAvailabilityCacheEntry>();
  #slotAvailabilityRequests = new Map<number, Promise<SlotAvailability>>();

  /**
   * @param {string} endpoint - The endpoint of the RPC provider
   * @param {number} blockConfirmations - Used to determine how many blocks behind the head a block is considered finalized. Not used if the network has a concrete finalization mechanism.
   * @param {object} eventEmitter - Used to monitor the number of RPC requests
   */
  private constructor(
    client: Rpc<SolanaRpcApi>,
    genesisHash: string,
    private endpoint: string,
    private eventEmitter: EventEmitter2,
    readonly decoder: SolanaDecoder,
    requestTimeout: number = REQUEST_TIMEOUT,
    treatLongTermStorageSkipAsSkipped = true,
    availabilityBatchSize = 1,
  ) {
    this.#client = client;
    this.#genesisBlockHash = genesisHash;
    this.#requestTimeout = requestTimeout;
    this.#treatLongTermStorageSkipAsSkipped = treatLongTermStorageSkipAsSkipped;
    this.#availabilityBatchSize =
      Number.isFinite(availabilityBatchSize) && availabilityBatchSize > 0
        ? Math.floor(availabilityBatchSize)
        : 1;
  }

  static async create(
    endpoint: string,
    eventEmitter: EventEmitter2,
    decoder: SolanaDecoder,
    config?: ISolanaEndpointConfig,
    treatLongTermStorageSkipAsSkipped = true,
    availabilityBatchSize = 1,
  ): Promise<SolanaApi> {
    try {
      // Keep-Alive is enabled by default, for more details see:
      // https://github.com/anza-xyz/kit/tree/main/packages/rpc-transport-http#config
      const client = createSolanaRpc(endpoint, {
        headers: {
          userAgent: `SubQuery Node ${packageVersion}`,
          ...(config?.headers as any), // TYPES ISSUE
        },
      });

      const genesisBlockHash = await client
        .getGenesisHash()
        .send({
          abortSignal: AbortSignal.timeout(
            config?.requestTimeout ?? REQUEST_TIMEOUT,
          ),
        })
        .catch((e) => {
          throw new Error('Failed to get genesis hash', { cause: e });
        });

      return new SolanaApi(
        client,
        genesisBlockHash,
        endpoint,
        eventEmitter,
        decoder,
        config?.requestTimeout,
        treatLongTermStorageSkipAsSkipped,
        availabilityBatchSize,
      );
    } catch (e) {
      console.error('CrateSoalana API', e);
      throw e;
    }
  }

  async getFinalizedBlockHeader(): Promise<Header> {
    const startedAt = Date.now();
    logger.debug('Requesting finalized Solana slot');
    try {
      const height = await this.getFinalizedBlockHeight();
      logger.debug(`Fetching finalized Solana header at slot ${height}`);
      // This needs retries becasue if the endpoint is load balanced you might get a different node that doesn't yet have this block
      const header = await backoffRetry(() => this.getHeaderByHeight(height));
      logger.debug(
        `Received finalized Solana header: slot=${
          header.blockHeight
        }, elapsedMs=${Date.now() - startedAt}`,
      );
      return header;
    } catch (e) {
      throw new Error('Failed to get finalized header', { cause: e });
    }
  }

  async getFinalizedBlockHeight(): Promise<number> {
    try {
      const finalizedHeight = await this.#client
        .getSlot({ commitment: 'finalized' })
        .send({ abortSignal: AbortSignal.timeout(this.#requestTimeout) });

      return Number(finalizedHeight);
    } catch (e) {
      throw new Error('Failed to get finalized height', { cause: e });
    }
  }

  async getBestBlockHeight(): Promise<number> {
    try {
      const confirmedHeight = await this.#client
        .getSlot({ commitment: 'confirmed' })
        .send({ abortSignal: AbortSignal.timeout(this.#requestTimeout) });

      return Number(confirmedHeight);
    } catch (e) {
      throw new Error('Failed to get best height', { cause: e });
    }
  }

  getRuntimeChain(): string {
    switch (this.#genesisBlockHash) {
      case '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d':
        return 'mainnet';
      case 'EKLxEB4xoEDq9AAn5HhFiP5WqdhNVc4An2HvJyzHzx7u': // Not tested
        return 'testnet;';
      case 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG':
        return 'devnet';
      default:
        return 'unknown';
    }
  }

  getGenesisHash(): string {
    return this.#genesisBlockHash;
  }

  getSpecName(): string {
    return 'solana';
  }

  async getHeaderByHeight(height: number | bigint): Promise<Header> {
    const slot = typeof height === 'number' ? BigInt(height) : height;
    const startedAt = Date.now();
    logger.debug(
      `Solana getBlock header request: slot=${slot}, commitment=confirmed, host=${
        new URL(this.endpoint).hostname
      }, timeoutMs=${this.#requestTimeout}`,
    );
    let block;
    try {
      block = await this.#client
        .getBlock(slot, {
          maxSupportedTransactionVersion: 0,
          transactionDetails: 'none',
          rewards: false,
          commitment: 'confirmed', // This is used by unfinalized blocks
        })
        .send({ abortSignal: AbortSignal.timeout(this.#requestTimeout) });
    } catch (e) {
      if (isSkippedSlotError(e, this.#treatLongTermStorageSkipAsSkipped)) {
        logger.debug(
          `Solana getBlock header response: slot=${slot}, status=skipped, elapsedMs=${
            Date.now() - startedAt
          }`,
        );
        throw new BlockUnavailableError();
      }
      logger.debug(
        `Solana getBlock header response: slot=${slot}, status=error, elapsedMs=${
          Date.now() - startedAt
        }`,
      );
      throw e;
    }

    if (!block) {
      logger.debug(
        `Solana getBlock header response: slot=${slot}, status=null, elapsedMs=${
          Date.now() - startedAt
        }`,
      );
      // No block for that slot
      throw new BlockUnavailableError();
    }

    const header = solanaBlockToHeader(block, Number(slot));
    logger.debug(
      `Solana getBlock header response: slot=${slot}, status=ok, hash=${
        header.blockHash
      }, elapsedMs=${Date.now() - startedAt}`,
    );
    return header;
  }

  async fetchBlock(blockNumber: number): Promise<IBlock<SolanaBlock>> {
    try {
      logger.debug(`Fetching Solana slot ${blockNumber} with getBlock`);
      const rawBlock = await this.#client
        .getBlock(BigInt(blockNumber), {
          encoding: 'json',
          transactionDetails: 'full',
          maxSupportedTransactionVersion: 0,
          commitment: BLOCK_COMMITMENT,
        })
        .send({ abortSignal: AbortSignal.timeout(this.#requestTimeout) });

      if (!rawBlock) {
        // No block for that slot
        throw new BlockUnavailableError();
      }

      this.eventEmitter.emit('fetchBlock');
      return formatBlockUtil(
        transformBlock(rawBlock, this.decoder),
        blockNumber,
      );
    } catch (e: any) {
      if (isSkippedSlotError(e, this.#treatLongTermStorageSkipAsSkipped)) {
        throw new BlockUnavailableError();
      }
      console.log('Failed to fetch block', blockNumber, e.message);
      throw this.handleError(e);
    }
  }

  private getAvailabilityWindow(blockNumber: number): {
    startSlot: number;
    endSlot: number;
  } {
    const startSlot =
      Math.floor(blockNumber / this.#availabilityBatchSize) *
      this.#availabilityBatchSize;

    return {
      startSlot,
      endSlot: startSlot + this.#availabilityBatchSize - 1,
    };
  }

  private async requestAvailableSlots(
    startSlot: number,
    endSlot: number,
  ): Promise<SlotAvailability> {
    logger.debug(
      `Checking Solana slot availability with getBlocks(${startSlot}, ${endSlot}) at ${BLOCK_COMMITMENT} commitment`,
    );
    const availableSlots = await this.#client
      .getBlocks(BigInt(startSlot), BigInt(endSlot), {
        commitment: BLOCK_COMMITMENT,
      })
      .send({ abortSignal: AbortSignal.timeout(this.#requestTimeout) });

    const availableSlotSet = new Set(availableSlots.map(Number));
    const highestAvailableSlot =
      availableSlotSet.size > 0 ? Math.max(...availableSlotSet) : undefined;

    logger.debug(
      `Solana getBlocks(${startSlot}, ${endSlot}) returned ${
        availableSlots.length
      } available slot(s)${
        highestAvailableSlot === undefined
          ? ''
          : `; highest available slot: ${highestAvailableSlot}`
      }`,
    );

    return { availableSlots: availableSlotSet, highestAvailableSlot };
  }

  async getRecoverySlots(
    startSlot: number,
    endSlot: number,
  ): Promise<number[]> {
    // Recovery windows have arbitrary bounds. The fetch cache is keyed only by startSlot.
    const { availableSlots } = await this.requestAvailableSlots(
      startSlot,
      endSlot,
    );
    return [...availableSlots].sort((a, b) => b - a);
  }

  private async getAvailableSlotsForWindow(
    startSlot: number,
    endSlot: number,
  ): Promise<SlotAvailability> {
    const cached = this.#slotAvailabilityCache.get(startSlot);
    if (cached && cached.expiresAt > Date.now()) {
      logger.debug(
        `Using cached Solana slot availability for getBlocks(${startSlot}, ${endSlot})`,
      );
      return cached.availability;
    }

    this.#slotAvailabilityCache.delete(startSlot);

    const pending = this.#slotAvailabilityRequests.get(startSlot);
    if (pending !== undefined) {
      logger.debug(
        `Waiting for in-flight Solana slot availability request for getBlocks(${startSlot}, ${endSlot})`,
      );
      return pending;
    }

    const request = this.requestAvailableSlots(startSlot, endSlot).then(
      (availability) => {
        this.#slotAvailabilityCache.set(startSlot, {
          availability,
          expiresAt: Date.now() + SLOT_AVAILABILITY_CACHE_TTL,
        });
        return availability;
      },
    );

    this.#slotAvailabilityRequests.set(startSlot, request);
    const clearPending = () => {
      if (this.#slotAvailabilityRequests.get(startSlot) === request) {
        this.#slotAvailabilityRequests.delete(startSlot);
      }
    };
    void request.then(clearPending, clearPending);

    return request;
  }

  async fetchBlocks(bufferBlocks: number[]): Promise<IBlock<SolanaBlock>[]> {
    if (!bufferBlocks.length) {
      return [];
    }

    const requestedStartSlot = Math.min(...bufferBlocks);
    const requestedEndSlot = Math.max(...bufferBlocks);
    let availabilityStartSlot = requestedStartSlot;
    let availabilityEndSlot = requestedEndSlot;
    let availability: SlotAvailability;

    if (bufferBlocks.length === 1) {
      const availabilityWindow = this.getAvailabilityWindow(bufferBlocks[0]);
      availabilityStartSlot = availabilityWindow.startSlot;
      availabilityEndSlot = availabilityWindow.endSlot;
      availability = await this.getAvailableSlotsForWindow(
        availabilityStartSlot,
        availabilityEndSlot,
      );
    } else {
      availability = await this.requestAvailableSlots(
        availabilityStartSlot,
        availabilityEndSlot,
      );
    }

    const skippedSlots = bufferBlocks.filter(
      (slot) =>
        !availability.availableSlots.has(slot) &&
        availability.highestAvailableSlot !== undefined &&
        slot < availability.highestAvailableSlot,
    );
    const slotsToFetch = bufferBlocks.filter(
      (slot) =>
        availability.availableSlots.has(slot) ||
        availability.highestAvailableSlot === undefined ||
        slot > availability.highestAvailableSlot,
    );

    logger.debug(
      `Solana slot availability from getBlocks(${availabilityStartSlot}, ${availabilityEndSlot}) for requested slots [${bufferBlocks.join(
        ', ',
      )}]; skipped: [${skippedSlots.join(
        ', ',
      )}]; fetching with getBlock: [${slotsToFetch.join(', ')}]`,
    );

    const fetchedBlocks = await Promise.all(
      slotsToFetch.map(async (slot) => {
        try {
          return await this.fetchBlock(slot);
        } catch (e) {
          // A slot beyond getBlocks' high-water mark is uncertain, not
          // skipped. Let getBlock decide; a confirmed skipped-slot response
          // is safe to omit from the batch result.
          if (e instanceof BlockUnavailableError) {
            logger.debug(
              `Solana getBlock confirmed slot ${slot} is unavailable`,
            );
            return undefined;
          }
          throw e;
        }
      }),
    );

    return fetchedBlocks.filter(
      (block): block is IBlock<SolanaBlock> => block !== undefined,
    );
  }

  get api(): Rpc<SolanaRpcApi> {
    return this.#client;
  }

  getSafeApi(blockHeight: number): SolanaSafeApi {
    return;
    // throw new Error('Safe Api is not supported');
  }

  // This method is designed to be compatible with @solana/web3.js so that @coral-xyz/anchor IDLs can be fetched.
  async getAccountInfo(address: unknown): Promise<{ data: Buffer } | null> {
    const addressStr =
      typeof address === 'string' ? address : (address as any).toBase58();
    assertIsAddress(addressStr);

    const res = await this.#client
      .getAccountInfo(addressStr, {
        encoding: 'base64',
      })
      .send({ abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT) });

    if (res.value) {
      return {
        data: Buffer.from(res.value.data[0], 'base64'),
      };
    }

    return null;
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async connect(): Promise<void> {
    logger.error('Ethereum API connect is not implemented');
    throw new Error('Not implemented: connect');
  }

  async disconnect(): Promise<void> {
    // NO-OP
    // TODO implement if websockets are supported
    // if (this.client instanceof WebSocketProvider) {
    //   await this.client.destroy();
    // } else {
    //   logger.warn('Disconnect called on HTTP provider');
    // }
  }

  handleError(e: Error): Error {
    if ((e as any)?.context?.statusCode === 429) {
      const { hostname } = new URL(this.endpoint);
      return new Error(`Rate Limited at endpoint: ${hostname}`);
    }

    return e;
  }
}
