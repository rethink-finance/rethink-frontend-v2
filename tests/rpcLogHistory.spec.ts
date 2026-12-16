import { describe, expect, it, vi } from "vitest";
import {
  ROLES_MOD_SETUP_TOPIC,
  rangeCapOf,
  readLogsBackward,
} from "../services/onchain/rpcLogHistory";

const OTHER_TOPIC = "0x" + "ab".repeat(32);

const log = (blockNumber: number, topic = OTHER_TOPIC, logIndex = 0) => ({
  topics: [topic],
  data: "0x",
  blockNumber: `0x${blockNumber.toString(16)}`,
  logIndex: `0x${logIndex.toString(16)}`,
});

/** A chain whose only logs are `logs`, served in any range up to `cap` blocks. */
const chain = (logs: ReturnType<typeof log>[], cap = Infinity) =>
  vi.fn((from: number, to: number) => {
    if (to - from + 1 > cap) {
      return Promise.reject(new Error(`query exceeds max block range ${cap}`));
    }
    return Promise.resolve(
      logs.filter((entry) => {
        const block = parseInt(entry.blockNumber, 16);
        return block >= from && block <= to;
      }),
    );
  });

describe("rangeCapOf", () => {
  it("reads the cap out of the RPC's range error", () => {
    expect(rangeCapOf(new Error("query exceeds max block range 100000"))).toBe(100000);
    expect(rangeCapOf(new Error("exceed maximum block range: 50000"))).toBe(50000);
    expect(rangeCapOf(new Error("execution reverted"))).toBeNull();
  });
});

describe("readLogsBackward", () => {
  // The Smart Bitcoin 01 High modifier, shrunk: set up at 525, permissions
  // granted in the same block, a member swapped at 642.
  const history = [
    log(525, OTHER_TOPIC, 0),
    log(525, ROLES_MOD_SETUP_TOPIC, 1),
    log(525, OTHER_TOPIC, 2),
    log(642, OTHER_TOPIC, 0),
  ];

  it("walks back from the head and stops at the window holding the setup event", async () => {
    const getLogs = chain([log(10), ...history]);
    const logs = await readLogsBackward(getLogs, {
      head: 1000,
      setupTopic: ROLES_MOD_SETUP_TOPIC,
      window: 100,
      concurrency: 1,
    });
    // Windows 901-1000 down to 501-600, and none below the setup.
    expect(getLogs).toHaveBeenCalledTimes(5);
    expect(Math.min(...getLogs.mock.calls.map(([from]) => from))).toBe(501);
    expect(logs).toEqual(history);
  });

  it("returns the same history when it reads several windows at once", async () => {
    const getLogs = chain([log(10), ...history]);
    const logs = await readLogsBackward(getLogs, {
      head: 1000,
      setupTopic: ROLES_MOD_SETUP_TOPIC,
      window: 100,
      concurrency: 4,
    });
    expect(logs).toEqual(history);
  });

  it("meets an RPC that caps the range lower, if the cap is still useful", async () => {
    const blocks = 60_000;
    const getLogs = chain([log(5_000, ROLES_MOD_SETUP_TOPIC), log(55_000)], 20_000);
    const logs = await readLogsBackward(getLogs, {
      head: blocks,
      setupTopic: ROLES_MOD_SETUP_TOPIC,
      window: 100_000,
      concurrency: 1,
    });
    expect(logs.map((entry) => parseInt(entry.blockNumber, 16))).toEqual([5_000, 55_000]);
  });

  it("gives up on an RPC whose cap is too small to read a history with", async () => {
    const getLogs = chain(history, 1_000);
    await expect(
      readLogsBackward(getLogs, { head: 1000, setupTopic: ROLES_MOD_SETUP_TOPIC }),
    ).rejects.toThrow(/max block range 1000/);
  });

  it("reads only down to the floor when the older history is already known", async () => {
    const getLogs = chain([...history, log(990)]);
    const logs = await readLogsBackward(getLogs, {
      head: 1000,
      floor: 951,
      setupTopic: ROLES_MOD_SETUP_TOPIC,
      window: 100,
    });
    expect(getLogs).toHaveBeenCalledTimes(1);
    expect(getLogs).toHaveBeenCalledWith(951, 1000);
    expect(logs).toEqual([log(990)]);
  });

  it("fails rather than return part of a history whose start is out of reach", async () => {
    const getLogs = chain(history);
    await expect(
      readLogsBackward(getLogs, {
        head: 1000,
        setupTopic: ROLES_MOD_SETUP_TOPIC,
        window: 100,
        maxWindows: 3,
        concurrency: 1,
      }),
    ).rejects.toThrow(/within 3 windows/);
  });

  it("stops at block 0 on a contract that never emitted the setup event", async () => {
    const getLogs = chain([log(3), log(250)]);
    const logs = await readLogsBackward(getLogs, {
      head: 300,
      setupTopic: ROLES_MOD_SETUP_TOPIC,
      window: 100,
    });
    expect(logs.map((entry) => parseInt(entry.blockNumber, 16))).toEqual([3, 250]);
  });
});
