# Bounty #310: Reading and Reacting to Contract State from a Frontend

**Difficulty:** Intermediate  
**Topics:** TypeScript SDK, Contract Queries, Events, WebSocket, Polling, React UI  
**Estimated Reading Time:** 15-20 minutes  

---

## Table of Contents

1. [Introduction](#introduction)
2. [Prerequisites](#prerequisites)
3. [Core Concepts](#core-concepts)
4. [Setting Up the Project](#setting-up-the-project)
5. [Querying Contract State with TypeScript SDK](#querying-contract-state-with-typescript-sdk)
6. [Listening to Contract Events](#listening-to-contract-events)
7. [Polling vs WebSocket: Choosing the Right Strategy](#polling-vs-websocket-choosing-the-right-strategy)
8. [Reacting to State Changes in the UI](#reacting-to-state-changes-in-the-ui)
9. [Tracking Transaction Status](#tracking-transaction-status)
10. [Complete Integration Example](#complete-integration-example)
11. [Best Practices](#best-practices)
12. [Conclusion](#conclusion)

---

## Introduction

Modern decentralized applications (dApps) need to display real-time contract state to users — token balances, vault positions, governance proposals, or live auction prices. This bounty covers the complete pipeline of reading contract state from a frontend, listening for changes, and updating the UI reactively.

We'll use a **TypeScript-based SDK** (compatible with ethers.js, viem, or any EVM-compatible library) to demonstrate patterns that work across chains and frameworks. The companion code lives in `src/frontend-integration.ts` and a minimal React hook example is included at the end.

By the end of this tutorial, you will be able to:

- Query any public or view function on a smart contract
- Subscribe to on-chain events and process them in real time
- Decide between polling and WebSocket strategies based on your use case
- Build a React hook that reactively updates UI components when state changes
- Track the status of user-initiated transactions from submission to finality

---

## Prerequisites

- Node.js 18+ and npm / pnpm / yarn
- Basic familiarity with TypeScript and React
- A smart contract deployed on a testnet (we use a mock `Counter` and `Vault` contract for examples)
- An RPC URL (HTTP and WebSocket) — we recommend Sepolia or Holesky testnets via Alchemy, Infura, or a public endpoint

---

## Core Concepts

Before diving into code, let's align on three key concepts:

### 1. Contract State

Smart contract state is stored in the contract's persistent storage. You read it via **query** (calling `view` or `pure` functions) which costs zero gas. You mutate state via **transactions** which cost gas and return a transaction hash.

### 2. Events

Events are structured log entries emitted by contracts during execution. They are cheap (gas-efficient) and serve as the primary mechanism for off-chain watchers to detect state changes. Each event has a topic (signature hash) and indexed parameters for efficient filtering.

### 3. Finality

A submitted transaction passes through stages: `pending` → `mined` (in a block) → `confirmed` (after N block confirmations). Your frontend should track these stages to provide accurate feedback to users.

---

## Setting Up the Project

Create the project and install dependencies:

```bash
mkdir frontend-contract-state && cd frontend-contract-state
npm init -y
npm install typescript @types/node ts-node ethers@6 @tanstack/react-query react
npx tsc --init --target ES2022 --moduleResolution node --outDir dist --rootDir src
```

Create the directory structure:

```bash
mkdir src
```

The full code is in `src/frontend-integration.ts`. For a React app, you would import the hooks from that module.

---

## Querying Contract State with TypeScript SDK

The most straightforward way to read contract state is by calling `view` functions through a provider. Here's a reusable query pattern:

### Basic Read: Counter Value

Assume a simple `Counter` contract with a `uint256 public count` and a `getCount()` view function.

```typescript
// src/frontend-integration.ts

import { ethers } from "ethers";

// --- Types ---

export interface ContractConfig {
  address: string;
  abi: ethers.InterfaceAbi;
}

export interface ChainConfig {
  rpcUrl: string;
  wsUrl?: string;
  chainId: number;
}

// --- Provider Setup ---

export function createProvider(config: ChainConfig): ethers.JsonRpcProvider {
  return new ethers.JsonRpcProvider(config.rpcUrl, config.chainId, {
    staticNetwork: true, // avoids extra eth_chainId calls
  });
}

export function createWebSocketProvider(
  config: ChainConfig
): ethers.WebSocketProvider | null {
  if (!config.wsUrl) return null;
  return new ethers.WebSocketProvider(config.wsUrl, config.chainId, {
    staticNetwork: true,
  });
}

// --- Contract Reader ---

export class ContractReader {
  private contract: ethers.Contract;

  constructor(
    provider: ethers.Provider,
    config: ContractConfig
  ) {
    this.contract = new ethers.Contract(
      config.address,
      config.abi,
      provider
    );
  }

  /**
   * Generic read: call any view function with optional args.
   */
  async read<T = unknown>(
    functionName: string,
    args: unknown[] = []
  ): Promise<T> {
    return this.contract[functionName](...args) as Promise<T>;
  }

  // --- Specific reads ---

  async getCount(): Promise<bigint> {
    return this.read<bigint>("getCount");
  }

  async getOwner(): Promise<string> {
    return this.read<string>("owner");
  }
}
```

### Batched Reads

When you need multiple state values simultaneously, batch them to reduce round trips:

```typescript
export async function readBatch(
  reader: ContractReader,
  calls: { fn: string; args?: unknown[] }[]
): Promise<unknown[]> {
  // With ethers v6, multiple static calls can be made; here we
  // use Promise.all for parallelism. In production, consider
  // multicall contracts (e.g. Multicall3) for atomic batched reads.
  return Promise.all(
    calls.map((c) => reader.read(c.fn, c.args))
  );
}
```

### Usage Example

```typescript
const provider = createProvider({
  rpcUrl: "https://sepolia.infura.io/v3/YOUR_KEY",
  chainId: 11155111,
});

const counterReader = new ContractReader(provider, {
  address: "0xYourCounterContract",
  abi: [
    "function getCount() view returns (uint256)",
    "function owner() view returns (address)",
  ],
});

const [count, owner] = await readBatch(counterReader, [
  { fn: "getCount" },
  { fn: "owner" },
]);

console.log(`Count: ${count}, Owner: ${owner}`);
```

---

## Listening to Contract Events

Events are the backbone of real-time dApps. Here's how to subscribe and handle them:

### Setting Up an Event Listener

```typescript
export class EventWatcher {
  private contract: ethers.Contract;
  private listeners: Map<string, ethers.ContractEventPayload> = new Map();

  constructor(
    provider: ethers.Provider,
    config: ContractConfig
  ) {
    // Use a signer-capable provider if you need to send txs too
    this.contract = new ethers.Contract(
      config.address,
      config.abi,
      provider
    );
  }

  /**
   * Subscribe to an event. The callback receives parsed event args.
   */
  on<T extends Record<string, unknown>>(
    eventName: string,
    callback: (args: T, event: ethers.EventLog) => void
  ): void {
    this.contract.on(eventName, (...args: unknown[]) => {
      const event = args[args.length - 1] as ethers.EventLog;
      // The second-to-last arg is the parsed event object
      const parsed = args[args.length - 2] as T;
      callback(parsed, event);
    });
  }

  /**
   * Query past events (useful for initial state hydration).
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
   * Remove all listeners.
   */
  removeAllListeners(eventName?: string): void {
    if (eventName) {
      this.contract.removeAllListeners(eventName);
    } else {
      this.contract.removeAllListeners();
    }
  }
}
```

### Handling Filtered Events

If your contract emits events with indexed parameters, you can filter by those parameters:

```typescript
// Filter events by a specific user address
const userFilter = contract.filters.Transfer(userAddress);
contract.on(userFilter, (from, to, value, event) => {
  console.log(`Transfer of ${value} tokens from ${from} to ${to}`);
});
```

### Initial State + Live Updates Pattern

A common pattern is to load past events for initial state, then subscribe to new events for live updates:

```typescript
async function initializeAndWatch(
  watcher: EventWatcher,
  onUpdate: (totalSupply: bigint) => void
) {
  // 1. Load past mint events
  const pastMints = await watcher.queryPastEvents("Mint", -1000);
  let totalSupply = pastMints.reduce(
    (sum, e) => sum + (e.args?.amount as bigint),
    0n
  );
  onUpdate(totalSupply);

  // 2. Subscribe to new mints
  watcher.on<{ amount: bigint }>("Mint", ({ amount }) => {
    totalSupply += amount;
    onUpdate(totalSupply);
  });
}
```

---

## Polling vs WebSocket: Choosing the Right Strategy

This is one of the most important architectural decisions for any dApp frontend. Here is a thorough comparison.

### Polling

Polling repeatedly queries the RPC endpoint on a timer (e.g., every 10 seconds).

| Pros | Cons |
|------|------|
| Simple to implement | Higher latency (up to your poll interval) |
| Works with any RPC (HTTP-only) | Unnecessary load on the RPC node |
| No persistent connection needed | Rate limits can be hit quickly |
| Easy to debug and reason about | Wastes bandwidth when nothing changes |

**When to use polling:**
- Data that changes infrequently (governance proposal status, vesting schedules)
- User-facing displays where 10–30 second latency is acceptable
- Applications behind HTTP-only RPC endpoints (e.g., public Infura/QuickNode)

### WebSocket

WebSocket maintains a persistent connection. The server pushes new events and block headers as they happen.

| Pros | Cons |
|------|------|
| Near-instant latency (sub-block) | Requires a WebSocket-capable RPC endpoint |
| No polling overhead | Connection can drop (needs reconnection logic) |
| Lower total bandwidth for active data | Slightly more complex setup |
| Ideal for real-time UIs | May not be supported by all RPC providers |

**When to use WebSocket:**
- Trading dashboards, order books, live auctions
- Any application where sub-second state updates matter
- Monitoring event-heavy contracts (DEX swaps, lending liquidations)

### Hybrid Approach

The best dApps use both: **polling for static queries** (token metadata, symbol, decimals) and **WebSocket for live data** (price feeds, event streams).

```typescript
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
```

---

## Reacting to State Changes in the UI

Now we bring state reads into a React component. We'll build a custom hook that:
1. Reads current state on mount
2. Subscribes to live updates (via polling or WebSocket)
3. Cleans up on unmount
4. Integrates with React Query for caching and refetching

### React Query Integration (Recommended)

React Query (TanStack Query) provides built-in caching, refetching, and deduplication.

```typescript
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

// --- React Hook ---

export function useContractRead<T>(
  reader: ContractReader | null,
  functionName: string,
  args: unknown[] = [],
  options: {
    pollIntervalMs?: number;
    enabled?: boolean;
  } = {}
) {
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

// --- Event-based invalidation hook ---

export function useEventInvalidation(
  watcher: EventWatcher | null,
  eventName: string,
  queryKeys: string[][],
  deps: unknown[] = []
) {
  const queryClient = useQueryClient();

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
```

### UI Component Example

```typescript
import React from "react";

interface CounterDisplayProps {
  reader: ContractReader | null;
  watcher: EventWatcher | null;
}

export function CounterDisplay({ reader, watcher }: CounterDisplayProps) {
  const {
    data: count,
    isLoading,
    error,
  } = useContractRead<bigint>(reader, "getCount");

  // Invalidate on CountChanged event
  useEventInvalidation(watcher, "CountChanged", [
    ["contractRead", "getCount"],
  ]);

  if (isLoading) return <div className="p-4">Loading counter...</div>;
  if (error) return <div className="p-4 text-red-500">Error: {error.message}</div>;

  return (
    <div className="p-4 border rounded-lg shadow-sm">
      <h2 className="text-xl font-semibold">Counter</h2>
      <p className="text-4xl font-mono mt-2">{count?.toString() ?? "—"}</p>
      <p className="text-sm text-gray-500 mt-1">
        Updates in real-time via {watcher ? "WebSocket events" : "polling"}
      </p>
    </div>
  );
}
```

### Manual State Update (WebSocket-Driven)

For ultra-low-latency UIs where you don't want to wait for a query round-trip, you can update state directly from event args:

```typescript
import { useState, useEffect } from "react";

export function useCounterState(
  reader: ContractReader | null,
  watcher: EventWatcher | null,
  pollIntervalMs = 10_000
) {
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
        console.error(err);
      }
    };

    fetch();
    const interval = setInterval(fetch, pollIntervalMs);
    return () => clearInterval(interval);
  }, [reader]);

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
```

---

## Tracking Transaction Status

When users send transactions, you must track their lifecycle to provide appropriate UI feedback.

### Transaction Lifecycle

```
User clicks "Submit"
  -> Sign in wallet (MetaMask, WalletConnect)
    -> Pending (txHash known, not yet in a block)
      -> Mined (included in a block)
        -> Confirmed (N block confirmations)
          -> Final (deep enough to be irreversible)
```

### Transaction Tracker

```typescript
export enum TxStatus {
  Idle = "idle",
  Signing = "signing",
  Pending = "pending",
  Mined = "mined",
  Confirmed = "confirmed",
  Failed = "failed",
  Reverted = "reverted",
}

export interface TxState {
  status: TxStatus;
  hash?: string;
  blockNumber?: number;
  confirmations: number;
  error?: string;
}

export class TransactionTracker {
  private state: TxState = {
    status: TxStatus.Idle,
    confirmations: 0,
  };

  private requiredConfirmations = 2;

  constructor(
    private provider: ethers.Provider,
    private onUpdate: (state: TxState) => void
  ) {}

  getState(): TxState {
    return { ...this.state };
  }

  async send(sendTx: () => Promise<ethers.TransactionResponse>): Promise<void> {
    try {
      // --- Signing ---
      this.update({ status: TxStatus.Signing });

      const txResponse = await sendTx();

      // --- Pending ---
      this.update({
        status: TxStatus.Pending,
        hash: txResponse.hash,
      });

      // --- Wait for mine ---
      const receipt = await txResponse.wait();

      if (receipt?.status === 0) {
        this.update({
          status: TxStatus.Reverted,
          blockNumber: receipt.blockNumber,
          error: `Transaction reverted at block ${receipt.blockNumber}`,
        });
        return;
      }

      // --- Mined ---
      this.update({
        status: TxStatus.Mined,
        blockNumber: receipt!.blockNumber,
        confirmations: receipt!.confirmations,
      });

      // --- Wait for confirmations ---
      const confirmedReceipt = await txResponse.wait(
        this.requiredConfirmations
      );

      this.update({
        status: TxStatus.Confirmed,
        blockNumber: confirmedReceipt!.blockNumber,
        confirmations: confirmedReceipt!.confirmations,
      });
    } catch (err) {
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
```

### React Hook for Transaction Tracking

```typescript
import { useState, useCallback } from "react";

export function useTransaction(provider: ethers.Provider | null) {
  const [txState, setTxState] = useState<TxState>({
    status: TxStatus.Idle,
    confirmations: 0,
  });

  const trackerRef = useRef<TransactionTracker | null>(null);

  if (provider && !trackerRef.current) {
    trackerRef.current = new TransactionTracker(provider, setTxState);
  }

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
```

### UI for Transaction Status

```typescript
function TxStatusBadge({ txState }: { txState: TxState }) {
  const statusColors: Record<TxStatus, string> = {
    [TxStatus.Idle]: "bg-gray-100 text-gray-600",
    [TxStatus.Signing]: "bg-yellow-100 text-yellow-700",
    [TxStatus.Pending]: "bg-blue-100 text-blue-700 animate-pulse",
    [TxStatus.Mined]: "bg-green-100 text-green-700",
    [TxStatus.Confirmed]: "bg-green-200 text-green-800",
    [TxStatus.Failed]: "bg-red-100 text-red-700",
    [TxStatus.Reverted]: "bg-red-200 text-red-800",
  };

  return (
    <div className={`px-3 py-1 rounded-full text-sm font-medium ${statusColors[txState.status]}`}>
      {txState.status === TxStatus.Pending && txState.hash && (
        <span>
          Pending{" "}
          <a
            href={`https://sepolia.etherscan.io/tx/${txState.hash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            {txState.hash.slice(0, 10)}...
          </a>
        </span>
      )}
      {txState.status === TxStatus.Failed && `Failed: ${txState.error}`}
      {txState.status === TxStatus.Reverted && "Transaction Reverted"}
      {![TxStatus.Pending, TxStatus.Failed, TxStatus.Reverted].includes(
        txState.status
      ) && <span>{txState.status.charAt(0).toUpperCase() + txState.status.slice(1)}</span>}
    </div>
  );
}
```

---

## Complete Integration Example

Here's a full working component that ties everything together:

```typescript
import React, { useMemo } from "react";

const COUNTER_ABI = [
  "function getCount() view returns (uint256)",
  "function increment() external",
  "event CountChanged(uint256 newCount)",
];

const COUNTER_ADDRESS = "0xYourCounterAddress";
const RPC_URL = "https://sepolia.infura.io/v3/YOUR_KEY";
const WS_URL = "wss://sepolia.infura.io/ws/v3/YOUR_KEY";

export function CounterApp() {
  // --- Provider & Contract Setup ---
  const provider = useMemo(
    () => createProvider({ rpcUrl: RPC_URL, chainId: 11155111 }),
    []
  );
  const wsProvider = useMemo(
    () => createWebSocketProvider({ rpcUrl: RPC_URL, wsUrl: WS_URL, chainId: 11155111 }),
    []
  );

  const contractConfig: ContractConfig = {
    address: COUNTER_ADDRESS,
    abi: COUNTER_ABI,
  };

  const reader = useMemo(
    () => new ContractReader(provider, contractConfig),
    [provider]
  );

  const wsReader = useMemo(
    () => (wsProvider ? new ContractReader(wsProvider, contractConfig) : null),
    [wsProvider]
  );

  const watcher = useMemo(
    () => (wsProvider ? new EventWatcher(wsProvider, contractConfig) : null),
    [wsProvider]
  );

  // --- State ---
  const { count, isLive } = useCounterState(
    wsReader ?? reader,
    watcher
  );

  const { txState, send, reset } = useTransaction(provider);

  // --- Actions ---
  const handleIncrement = async () => {
    const signer = await provider.getSigner();
    const contract = new ethers.Contract(COUNTER_ADDRESS, COUNTER_ABI, signer);
    await send(() => contract.increment());
  };

  return (
    <div className="max-w-md mx-auto mt-10 space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Counter dApp</h1>
        <span className={`text-xs px-2 py-1 rounded ${isLive ? "bg-green-200" : "bg-yellow-200"}`}>
          {isLive ? "Live" : "Polling"}
        </span>
      </div>

      <CounterDisplay reader={wsReader ?? reader} watcher={watcher} />
      <TxStatusBadge txState={txState} />

      <div className="flex gap-2">
        <button
          onClick={handleIncrement}
          disabled={txState.status === TxStatus.Pending}
          className="px-4 py-2 bg-blue-600 text-white rounded-lg disabled:opacity-50"
        >
          Increment
        </button>
        <button
          onClick={reset}
          className="px-4 py-2 bg-gray-200 rounded-lg"
        >
          Reset Status
        </button>
      </div>
    </div>
  );
}
```

---

## Best Practices

### 1. Always Provide Fallbacks
Never assume WebSocket is available. Always fall back to polling. Your UI should gracefully display the connection mode.

### 2. Debounce Rapid Events
Some contracts emit events in quick succession (e.g., a MEV bot). Debounce updates to avoid thrashing the UI:

```typescript
function debounce<T extends (...args: unknown[]) => void>(
  fn: T,
  ms: number
): T {
  let timer: ReturnType<typeof setTimeout>;
  return ((...args: unknown[]) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  }) as T;
}
```

### 3. Manage Connection Lifecycle
Always clean up listeners in `useEffect` return functions. Reconnect WebSocket on disconnect with exponential backoff.

### 4. Cache Queries
Use React Query or a similar library to avoid redundant RPC calls when multiple components request the same data.

### 5. Monitor RPC Usage
Track the number of RPC calls your app makes. Use batch requests (Multicall3) to combine multiple reads into one call. Most free-tier RPCs have limits of ~100k calls/day.

### 6. Handle Chain Reorganizations
For critical applications (exchanges, bridges), listen for reorgs by comparing the latest block hash at intervals. WebSocket providers can emit `block` events for this.

### 7. Error Boundaries
Wrap contract interactions in try/catch. Network errors, rate limits, and RPC failures are common. Show user-friendly error messages, not raw stack traces.

---

## Conclusion

You now have a complete toolkit for reading and reacting to contract state from a frontend. We covered:

- **Querying** contract state via the TypeScript SDK with typed view functions
- **Listening** to events for real-time updates
- **Choosing** between polling and WebSocket strategies based on latency requirements
- **Building** React hooks that reactively update UI components
- **Tracking** transaction status through the full lifecycle

The accompanying code in `src/frontend-integration.ts` provides all the utility classes and hooks ready to drop into your project. Adapt the contract addresses, ABIs, and RPC URLs to your specific deployment.

For further reading:
- [ethers.js v6 Documentation](https://docs.ethers.org/v6/)
- [TanStack Query (React Query)](https://tanstack.com/query/latest)
- [Multicall3 Smart Contract](https://github.com/mds1/multicall)

---

*Bounty #310 — Completed for Nous Research Hermes Agent. Tutorial and code by Bounty Contributor.*
