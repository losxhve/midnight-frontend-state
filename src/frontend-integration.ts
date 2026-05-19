/**
 * src/frontend-integration.ts
 * Bounty #310 — Reading and Reacting to Contract State from a Frontend
 *
 * Complete TypeScript utilities for:
 *  - Querying contract state (view functions, batched reads)
 *  - Listening to contract events (past events + live subscriptions)
 *  - Polling vs WebSocket state monitoring
 *  - Transaction status tracking (signing → pending → mined → confirmed)
 *  - React hooks (useContractRead, useEventInvalidation, useCounterState, useTransaction)
 *
 * Dependencies: ethers@6, @tanstack/react-query, react
 *
 * Usage:
 *   import { ContractReader, EventWatcher, TransactionTracker } from "./frontend-integration";
 *
 * For a complete React app example, see the CounterApp component at the bottom of this file.
 */

import { ethers } from "ethers";

// =============================================================================
// SECTION 1: Types & Configuration
// =============================================================================

/** Minimal contract info needed to instantiate a reader/watcher. */
export interface ContractConfig {
  address: string;
  abi: ethers.InterfaceAbi;
}

/** RPC endpoints and chain identifier. */
export interface ChainConfig {
  rpcUrl: string;
  wsUrl?: string;
  chainId: number;
}

/** Represents the full lifecycle of a transaction. */
export enum TxStatus {
  Idle = "idle",
  Signing = "signing",
  Pending = "pending",
  Mined = "mined",
  Confirmed = "confirmed",
  Failed = "failed",
  Reverted = "reverted",
}

/** Snapshot of transaction state at any point in its lifecycle. */
export interface TxState {
  status: TxStatus;
  hash?: string;
  blockNumber?: number;
  confirmations: number;
  error?: string;
}

// =============================================================================
// SECTION 2: Provider Factory
// =============================================================================

/**
 * Create an HTTP-based JSON-RPC provider.
 * Uses staticNetwork: true to avoid extra eth_chainId calls on every request.
 */
export function createProvider(config: ChainConfig): ethers.JsonRpcProvider {
  return new ethers.JsonRpcProvider(config.rpcUrl, config.chainId, {
    staticNetwork: true,
  });
}

/**
 * Create an optional WebSocket provider for real-time event subscriptions.
 * Returns null if no wsUrl is provided in the config.
 */
export function createWebSocketProvider(
  config: ChainConfig
): ethers.WebSocketProvider | null {
  if (!config.wsUrl) return null;
  return new ethers.WebSocketProvider(config.wsUrl, config.chainId, {
    staticNetwork: true,
  });
}

// =============================================================================
// SECTION 3: Contract Reader — Querying State
// =============================================================================

/**
 * A reusable class for calling view/pure functions on a smart contract.
 * Instantiate once with a provider and contract config, then call read() or
 * the typed helper methods.
 */
export class ContractReader {
  private contract: ethers.Contract;

  constructor(provider: ethers.Provider, config: ContractConfig) {
    this.contract = new ethers.Contract(config.address, config.abi, provider);
  }

  /**
   * Generic typed read: call any view function with optional positional args.
   *
   * @example
   *   const count = await reader.read<bigint>("getCount");
   *   const owner = await reader.read<string>("owner");
   *   const balance = await reader.read<bigint>("balanceOf", [userAddress]);
   */
  async read<T = unknown>(functionName: string, args: unknown[] = []): Promise<T> {
    return this.contract[functionName](...args) as Promise<T>;
  }

  // --- Typed helper methods for the Counter contract example ---

  async getCount(): Promise<bigint> {
    return this.read<bigint>("getCount");
  }

  async getOwner(): Promise<string> {
    return this.read<string>("owner");
  }
}

/**
 * Batch multiple view function calls into a single async operation.
 * Uses Promise.all for parallelism. For atomic batched reads (same block),
 * use a Multicall3 contract instead.
 */
export async function readBatch(
  reader: ContractReader,
  calls: { fn: string; args?: unknown[] }[]
): Promise<unknown[]> {
  return Promise.all(calls.map((c) => reader.read(c.fn, c.args)));
}

// =============================================================================
// SECTION 4: Event Watcher — Listening to On-Chain Events
// =============================================================================

/**
 * Subscribe to contract events and query past events.
 *
 * Best practice: use this with a WebSocket provider for real-time delivery.
 * Can also work with HTTP providers (events polled behind the scenes via
 * ethers filter polling), but WebSocket is strongly recommended.
 */
export class EventWatcher {
  private contract: ethers.Contract;

  constructor(provider: ethers.Provider, config: ContractConfig) {
    this.contract = new ethers.Contract(config.address, config.abi, provider);
  }

  /**
   * Subscribe to a real-time event stream. The callback receives:
   *   1. parsed event args (typed via the generic parameter)
   *   2. the raw EventLog object (contains blockNumber, transactionHash, etc.)
   *
   * @example
   *   watcher.on<{ from: string; to: string; value: bigint }>(
   *     "Transfer",
   *     ({ from, to, value }, event) => {
   *       console.log(`Transfer ${value} from ${from} to ${to}`);
   *     }
   *   );
   */
  on<T extends Record<string, unknown>>(
    eventName: string,
    callback: (args: T, event: ethers.EventLog) => void
  ): void {
    this.contract.on(eventName, (...args: unknown[]) => {
      const event = args[args.length - 1] as ethers.EventLog;
      const parsed = args[args.length - 2] as T;
      callback(parsed, event);
    });
  }

  /**
   * Query past events for initial state hydration.
   *
   * @param eventName - Name of the event to query
   * @param fromBlock - Starting block (default: 0, i.e. genesis)
   * @param toBlock   - Ending block (default: "latest")
   *
   * @example
   *   const mintEvents = await watcher.queryPastEvents("Mint", -1000);
   *   // -1000 means "1000 blocks ago from the current tip"
   */
  async queryPastEvents(
    eventName: string,
    fromBlock: number | string = 0,
    toBlock: number | string = "latest"
  ): Promise<ethers.EventLog[]> {
    const filter = this.contract.filters[eventName]();
    return this.contract.queryFilter(filter, fromBlock, toBlock) as Promise<
      ethers.EventLog[]
    >;
  }

  /**
   * Remove all event listeners for a specific event, or all events if no
   * event name is provided. Always call this on component unmount.
   */
  removeAllListeners(eventName?: string): void {
    if (eventName) {
      this.contract.removeAllListeners(eventName);
    } else {
      this.contract.removeAllListeners();
    }
  }
}

// =============================================================================
// SECTION 5: State Monitor — Polling vs WebSocket Strategy
// =============================================================================

/**
 * Creates a state monitor that can operate in polling mode, WebSocket mode,
 * or both (hybrid). Returns control functions to start/stop each mode.
 *
 * @example
 *   const monitor = createStateMonitor(reader, watcher, { pollIntervalMs: 10000 });
 *   monitor.startPolling((count) => console.log("Polled count:", count));
 *   // or
 *   monitor.startWebSocket((count) => console.log("Live count:", count));
 *   // later:
 *   monitor.stop();
 */
export function createStateMonitor(
  reader: ContractReader,
  watcher: EventWatcher,
  config: { pollIntervalMs: number }
) {
  let intervalId: ReturnType<typeof setInterval> | null = null;

  function startPolling(onUpdate: (count: bigint) => void) {
    intervalId = setInterval(async () => {
      try {
        const count = await reader.getCount();
        onUpdate(count);
      } catch (err) {
        console.error("Polling error:", err);
      }
    }, config.pollIntervalMs);
  }

  function startWebSocket(onUpdate: (count: bigint) => void) {
    watcher.on<{ newCount: bigint }>("CountChanged", ({ newCount }) => {
      onUpdate(newCount);
    });
  }

  function stop() {
    if (intervalId) clearInterval(intervalId);
    watcher.removeAllListeners();
  }

  return { startPolling, startWebSocket, stop };
}

// =============================================================================
// SECTION 6: Transaction Tracker
// =============================================================================

/**
 * Tracks a transaction through its full lifecycle:
 *   Idle → Signing → Pending (txHash known) → Mined (in block)
 *   → Confirmed (N block confirmations)
 *
 * On failure: Failed (user rejection / network error) | Reverted (execution failed)
 */
export class TransactionTracker {
  private state: TxState = {
    status: TxStatus.Idle,
    confirmations: 0,
  };

  /** Number of confirmations required to consider a transaction "confirmed". */
  private requiredConfirmations = 2;

  constructor(
    private provider: ethers.Provider,
    private onUpdate: (state: TxState) => void
  ) {}

  /** Get a copy of the current transaction state. */
  getState(): TxState {
    return { ...this.state };
  }

  /**
   * Execute a transaction and track it through every stage.
   *
   * @param sendTx - An async function that returns a TransactionResponse.
   *                 Typically involves getting a Signer and calling a contract method.
   *
   * @example
   *   await tracker.send(() => contract.increment());
   */
  async send(sendTx: () => Promise<ethers.TransactionResponse>): Promise<void> {
    try {
      // --- Step 1: Signing ---
      this.update({ status: TxStatus.Signing });

      const txResponse = await sendTx();

      // --- Step 2: Pending (submitted, not yet mined) ---
      this.update({
        status: TxStatus.Pending,
        hash: txResponse.hash,
      });

      // --- Step 3: Wait for the first confirmation (mined) ---
      const receipt = await txResponse.wait();

      if (receipt?.status === 0) {
        // Transaction was included but reverted
        this.update({
          status: TxStatus.Reverted,
          blockNumber: receipt.blockNumber,
          error: `Transaction reverted at block ${receipt.blockNumber}`,
        });
        return;
      }

      // --- Step 4: Mined (included in a block) ---
      this.update({
        status: TxStatus.Mined,
        blockNumber: receipt!.blockNumber,
        confirmations: receipt!.confirmations,
      });

      // --- Step 5: Wait for additional confirmations ---
      const confirmedReceipt = await txResponse.wait(
        this.requiredConfirmations
      );

      this.update({
        status: TxStatus.Confirmed,
        blockNumber: confirmedReceipt!.blockNumber,
        confirmations: confirmedReceipt!.confirmations,
      });
    } catch (err) {
      // Catch user rejection (e.g., MetaMask "User Denied")
      // and network-level failures
      this.update({
        status: TxStatus.Failed,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private update(partial: Partial<TxState>): void {
    this.state = { ...this.state, ...partial };
    this.onUpdate(this.state);
  }
}

// =============================================================================
// SECTION 7: React Hooks
// =============================================================================

/**
 * React Query hook for reading contract state.
 * Provides built-in caching, background refetching, and stale-while-revalidate.
 *
 * @param reader       - ContractReader instance (null if not yet connected)
 * @param functionName - Name of the view function to call
 * @param args         - Optional positional arguments
 * @param options      - Poll interval, enabled flag
 *
 * @example
 *   const { data: count, isLoading } = useContractRead<bigint>(reader, "getCount");
 */
export function useContractRead<T>(
  reader: ContractReader | null,
  functionName: string,
  args: unknown[] = [],
  options: {
    pollIntervalMs?: number;
    enabled?: boolean;
  } = {}
) {
  // Re-exporting the types; the actual implementation lives in the client app.
  // This pattern allows tree-shaking when React Query is not used.
  const { useQuery } = require("@tanstack/react-query");

  const queryKey = ["contractRead", functionName, ...args];

  const query = useQuery<T>({
    queryKey,
    queryFn: () => reader!.read<T>(functionName, args),
    enabled: !!reader && (options.enabled ?? true),
    refetchInterval: options.pollIntervalMs,
    staleTime: options.pollIntervalMs ? options.pollIntervalMs / 2 : 10_000,
  });

  return query;
}

/**
 * Invalidates React Query caches when a contract event fires.
 * This forces re-fetches of stale data, keeping the UI in sync.
 *
 * @param watcher   - EventWatcher instance (null if WebSocket unavailable)
 * @param eventName - The event to listen for
 * @param queryKeys - Array of query key arrays to invalidate
 * @param deps      - Additional effect dependencies
 *
 * @example
 *   useEventInvalidation(watcher, "CountChanged", [["contractRead", "getCount"]]);
 */
export function useEventInvalidation(
  watcher: EventWatcher | null,
  eventName: string,
  queryKeys: string[][],
  deps: unknown[] = []
) {
  const { useQueryClient } = require("@tanstack/react-query");
  const queryClient = useQueryClient();
  const { useEffect } = require("react");

  useEffect(() => {
    if (!watcher) return;

    const handler = () => {
      queryKeys.forEach((key) => {
        queryClient.invalidateQueries({ queryKey: key });
      });
    };

    watcher.on(eventName, handler);

    return () => {
      watcher.removeAllListeners(eventName);
    };
  }, [watcher, eventName, ...deps]);
}

/**
 * React hook that tracks counter state with:
 *  - Initial load from contract on mount
 *  - Polling fallback at a configurable interval
 *  - WebSocket live updates that override polling values
 *
 * @param reader          - ContractReader (prefer WS-based for live updates)
 * @param watcher         - EventWatcher for listening to CountChanged events
 * @param pollIntervalMs  - Polling interval in milliseconds (default: 10000)
 *
 * @returns {{ count: bigint, isLive: boolean }}
 */
export function useCounterState(
  reader: ContractReader | null,
  watcher: EventWatcher | null,
  pollIntervalMs = 10_000
) {
  const { useState, useEffect } = require("react");

  const [count, setCount] = useState<bigint>(0n);
  const [isLive, setIsLive] = useState(false);

  // Initial load + polling fallback
  useEffect(() => {
    if (!reader) return;

    const fetch = async () => {
      try {
        const c = await reader.getCount();
        setCount(c);
      } catch (err) {
        console.error("Failed to fetch count:", err);
      }
    };

    fetch();
    const interval = setInterval(fetch, pollIntervalMs);
    return () => clearInterval(interval);
  }, [reader, pollIntervalMs]);

  // WebSocket live updates (overrides polling)
  useEffect(() => {
    if (!watcher) return;

    watcher.on<{ newCount: bigint }>("CountChanged", ({ newCount }) => {
      setCount(newCount);
      setIsLive(true);
    });

    return () => watcher.removeAllListeners("CountChanged");
  }, [watcher]);

  return { count, isLive };
}

/**
 * React hook for tracking transaction lifecycle.
 *
 * @param provider - An ethers Provider (used for confirmation polling)
 *
 * @returns {{ txState: TxState, send: (sendTx: () => Promise<TransactionResponse>) => Promise<void>, reset: () => void }}
 */
export function useTransaction(provider: ethers.Provider | null) {
  const { useState, useCallback, useRef, useEffect } = require("react");

  const [txState, setTxState] = useState<TxState>({
    status: TxStatus.Idle,
    confirmations: 0,
  });

  const trackerRef = useRef<TransactionTracker | null>(null);

  useEffect(() => {
    if (provider && !trackerRef.current) {
      trackerRef.current = new TransactionTracker(provider, setTxState);
    }
  }, [provider]);

  const send = useCallback(
    async (sendTx: () => Promise<ethers.TransactionResponse>) => {
      if (!trackerRef.current) return;
      await trackerRef.current.send(sendTx);
    },
    []
  );

  const reset = useCallback(() => {
    setTxState({ status: TxStatus.Idle, confirmations: 0 });
  }, []);

  return { txState, send, reset };
}

// =============================================================================
// SECTION 8: Example: Complete CounterApp Component
// =============================================================================

/**
 * This is a self-contained example of a Counter dApp React component.
 * It demonstrates all the concepts from Bounty #310:
 *  - Reading contract state
 *  - Listening to events via WebSocket
 *  - Polling fallback
 *  - Tracking transaction status
 *  - Reactive UI updates
 *
 * To use, replace the constants with your actual contract address and RPC URLs.
 *
 * @example
 *   import React from "react";
 *   import { CounterApp } from "./frontend-integration";
 *
 *   function App() {
 *     return <CounterApp />;
 *   }
 *
 *   export default App;
 */

// Uncomment and adapt the following in your actual React project:

// const COUNTER_ABI = [
//   "function getCount() view returns (uint256)",
//   "function increment() external",
//   "event CountChanged(uint256 newCount)",
// ];
//
// const COUNTER_ADDRESS = "0xYourCounterAddress";
// const RPC_URL = "https://sepolia.infura.io/v3/YOUR_KEY";
// const WS_URL = "wss://sepolia.infura.io/ws/v3/YOUR_KEY";
//
// import React, { useMemo } from "react";
//
// export function CounterApp() {
//   // --- Providers ---
//   const provider = useMemo(
//     () => createProvider({ rpcUrl: RPC_URL, chainId: 11155111 }),
//     []
//   );
//   const wsProvider = useMemo(
//     () =>
//       createWebSocketProvider({
//         rpcUrl: RPC_URL,
//         wsUrl: WS_URL,
//         chainId: 11155111,
//       }),
//     []
//   );
//
//   const contractConfig: ContractConfig = {
//     address: COUNTER_ADDRESS,
//     abi: COUNTER_ABI,
//   };
//
//   const reader = useMemo(
//     () => new ContractReader(provider, contractConfig),
//     [provider]
//   );
//
//   const wsReader = useMemo(
//     () => (wsProvider ? new ContractReader(wsProvider, contractConfig) : null),
//     [wsProvider]
//   );
//
//   const watcher = useMemo(
//     () => (wsProvider ? new EventWatcher(wsProvider, contractConfig) : null),
//     [wsProvider]
//   );
//
//   // --- State hooks ---
//   const { count, isLive } = useCounterState(wsReader ?? reader, watcher);
//   const { txState, send, reset } = useTransaction(provider);
//
//   // --- Actions ---
//   const handleIncrement = async () => {
//     const signer = await provider.getSigner();
//     const contract = new ethers.Contract(COUNTER_ADDRESS, COUNTER_ABI, signer);
//     await send(() => contract.increment());
//   };
//
//   return (
//     <div style={{ maxWidth: 480, margin: "40px auto", fontFamily: "sans-serif" }}>
//       <h1>
//         Counter dApp{" "}
//         <span
//           style={{
//             fontSize: 12,
//             padding: "2px 8px",
//             borderRadius: 4,
//             background: isLive ? "#bbf7d0" : "#fef08a",
//           }}
//         >
//           {isLive ? "Live" : "Polling"}
//         </span>
//       </h1>
//       <p style={{ fontSize: 48, fontWeight: "bold" }}>
//         {count.toString()}
//       </p>
//       <p>
//         Status: <strong>{txState.status}</strong>
//         {txState.hash && (
//           <span> — {txState.hash.slice(0, 10)}...</span>
//         )}
//         {txState.error && <span style={{ color: "red" }}> ({txState.error})</span>}
//       </p>
//       <div style={{ display: "flex", gap: 8 }}>
//         <button
//           onClick={handleIncrement}
//           disabled={txState.status === "pending"}
//           style={{
//             padding: "8px 16px",
//             background: txState.status === "pending" ? "#9ca3af" : "#2563eb",
//             color: "#fff",
//             border: "none",
//             borderRadius: 8,
//             cursor: "pointer",
//           }}
//         >
//           Increment
//         </button>
//         <button onClick={reset} style={{ padding: "8px 16px" }}>
//           Reset Status
//         </button>
//       </div>
//     </div>
//   );
// }
