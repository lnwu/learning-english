import { describe, it, expect } from "bun:test";
import { WordsLedger } from "./wordsLedger";
import { Words } from "./wordsStore";
import { createNoopQueueStorage, type QueueStorage } from "./queueStorage";
import { type WordMemory } from "./masteryModel";
import {
  createMemoryQueueStorage,
  makeDoc,
  makeMemory as memory,
  makeQueueItem,
  makeStats,
  makeWordData,
  useConsoleSpy,
} from "./testSupport";
import type { WordSense } from "./wordSenses";
import type { WordDocSnapshot, WordOperation, WordsRepo } from "./wordsRepo";

class FakeRepo implements WordsRepo {
  readonly userId = "user-1";
  readonly batchLimit = 500;
  readonly operations: WordOperation[][] = [];
  readonly added: Array<{ word: string; senses: WordSense[] }> = [];
  readonly deleted: string[] = [];
  failure: { code: string } | null = null;
  onCommit: (() => void) | null = null;
  private handlers: {
    onDocs: (docs: WordDocSnapshot[]) => void;
    onError: (error: unknown) => void;
  } | null = null;

  subscribeWords(handlers: {
    onDocs: (docs: WordDocSnapshot[]) => void;
    onError: (error: unknown) => void;
  }) {
    this.handlers = handlers;
    return () => {
      this.handlers = null;
    };
  }

  async addWord(word: string, senses: WordSense[]) {
    this.added.push({ word, senses });
    return `id-${word}`;
  }

  async deleteWord(wordId: string) {
    this.deleted.push(wordId);
  }

  async commitWordOperations(operations: WordOperation[]) {
    this.onCommit?.();
    if (this.failure) throw this.failure;
    this.operations.push(operations);
  }

  async loadPracticeTime() {
    return new Map<string, number>();
  }

  async loadPracticeSeconds() {
    return 0;
  }

  async addPracticeTime() {}

  emit(docs: WordDocSnapshot[]) {
    this.handlers?.onDocs(docs);
  }
}

const setup = () => {
  const repo = new FakeRepo();
  const queue = createMemoryQueueStorage();
  const words = new Words();
  const ledger = new WordsLedger({ words, repo, queue });
  ledger.start();
  return { repo, queue, words, ledger };
};

describe("WordsLedger 记分与快照", () => {
  useConsoleSpy("error");

  it("答对后立即入队并刷新待同步计数", () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    expect(ledger.getStatus().loading).toBe(false);

    ledger.recordReview("apple", 3, { inputTimeSeconds: 2.5 });

    expect(ledger.getStatus().pendingCount).toBe(1);
    const queued = queue.get("id-apple")!;
    expect(queued.data.memory.state).toBe("learning");
    expect(queued.data.stats.reviewDays).toBe(1);
    expect(queued.data.stats.dailyReviews).toBe(1);
    expect(queued.data.inputTimes).toEqual([2.5]);
    expect(queued.data.reviews).toHaveLength(1);
    expect(queued.data.reviews[0]).toMatchObject({ g: 3, h: false, r: null });
  });

  it("答错写入答错评级并累计复习日", () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);

    ledger.recordReview("apple", 1);

    const queued = queue.get("id-apple")!;
    expect(queued.data.memory.state).toBe("learning");
    expect(queued.data.memory.lastGrade).toBe(1);
    expect(queued.data.inputTimes).toEqual([]);
    expect(queued.data.reviews[0]).toMatchObject({ g: 1, h: false });
  });

  it("快照落后于本地队列时保留本地练习数据", () => {
    const { repo, words, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 1 });
    const localReviewAt = words.getWordData("apple")!.memory.lastReviewAt;

    repo.emit([makeDoc("apple")]);

    expect(words.getWordData("apple")!.memory.lastReviewAt).toBe(localReviewAt);
    expect(words.getWordData("apple")!.memory.reps).toBe(1);
    expect(ledger.getStatus().pendingCount).toBe(1);
  });

  it("远端已包含复习时清理过期队列条目", () => {
    const { repo, queue, words, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 1 });

    repo.emit([
      makeDoc("apple", {
        memory: memory({
          state: "review",
          stability: 10,
          difficulty: 5,
          lastReviewAt: Date.now() + 60_000,
          due: Date.now(),
          reps: 5,
        }),
        stats: makeStats({ reviewDays: 5 }),
      }),
    ]);

    expect(queue.load()).toHaveLength(0);
    expect(ledger.getStatus().pendingCount).toBe(0);
    expect(words.getWordData("apple")!.memory.reps).toBe(5);
  });

  it("订阅者在状态变化时收到通知，取消订阅后不再收到", () => {
    const { repo, ledger } = setup();
    let notifications = 0;
    const unsubscribe = ledger.subscribe(() => {
      notifications += 1;
    });

    repo.emit([makeDoc("apple")]);
    expect(notifications).toBeGreaterThan(0);

    unsubscribe();
    const before = notifications;
    ledger.recordReview("apple", 3, { inputTimeSeconds: 1 });
    expect(notifications).toBe(before);
  });

  it("未登录时清空词库、计数归零且状态不再是加载中", () => {
    const words = new Words();
    words.setWordData("apple", makeWordData("apple"));
    const ledger = new WordsLedger({
      words,
      repo: null,
      queue: createNoopQueueStorage(),
    });

    ledger.start();

    expect(words.wordCount).toBe(0);
    expect(ledger.getStatus().loading).toBe(false);
    expect(ledger.getStatus().pendingCount).toBe(0);
  });
});

describe("WordsLedger 同步", () => {
  useConsoleSpy("error");
  useConsoleSpy("warn");

  it("提交记忆状态与复习日志后出队", async () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 2 });
    const queued = queue.get("id-apple")!;

    await ledger.sync();

    expect(repo.operations).toHaveLength(1);
    const operation = repo.operations[0][0];
    expect(operation.type).toBe("update");
    if (operation.type !== "update") throw new Error("expected update");
    expect(operation.wordId).toBe("id-apple");
    const fields = operation.fields as {
      memory: WordMemory;
      stats: { reviewDays: number };
      inputTimes: number[];
      reviews: unknown[];
    };
    expect(fields.memory.lastReviewAt).toBe(queued.data.memory.lastReviewAt);
    expect(fields.stats.reviewDays).toBe(1);
    expect(fields.inputTimes).toEqual([2]);
    expect(fields.reviews).toHaveLength(1);
    expect(queue.load()).toHaveLength(0);
    expect(ledger.getStatus().pendingCount).toBe(0);
  });

  it("并发触发时只执行一次同步", async () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 1 });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let commits = 0;
    repo.commitWordOperations = async () => {
      commits += 1;
      await gate;
    };

    const first = ledger.sync();
    const second = ledger.sync();
    release();
    await Promise.all([first, second]);

    expect(commits).toBe(1);
    expect(queue.load()).toHaveLength(0);
  });

  it("同一批持续失败时重试到上限后丢弃并计数一次", async () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 1 });
    repo.failure = { code: "unavailable" };

    await ledger.sync();
    expect(queue.get("id-apple")!.retryCount).toBe(1);
    expect(ledger.getStatus().pendingCount).toBe(1);
    expect(ledger.getStatus().dataLostCount).toBe(0);

    await ledger.sync();
    await ledger.sync();

    expect(queue.load()).toHaveLength(0);
    expect(ledger.getStatus().dataLostCount).toBe(1);
  });

  it("词已删除时按 not-found 直接出队且不计数据丢失", async () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    queue.save(makeQueueItem("id-ghost", "ghost"));
    repo.failure = { code: "not-found" };

    await ledger.sync();

    expect(queue.load()).toHaveLength(0);
    expect(ledger.getStatus().dataLostCount).toBe(0);
  });

  it("未登录时同步为 no-op", async () => {
    const ledger = new WordsLedger({
      words: new Words(),
      repo: null,
      queue: createNoopQueueStorage(),
    });

    await ledger.sync();

    expect(ledger.getStatus().syncing).toBe(false);
  });

  it("队列为空时不触发提交", async () => {
    const { repo, ledger } = setup();
    repo.emit([makeDoc("apple")]);

    await ledger.sync();

    expect(repo.operations).toHaveLength(0);
  });
});

describe("WordsLedger 存储回退", () => {
  useConsoleSpy("error");

  it("队列存储回退内存时标记 storageFailed", () => {
    const repo = new FakeRepo();
    let fallback = false;
    const queue: QueueStorage = {
      load: () => [],
      get: () => null,
      save: () => {
        fallback = true;
      },
      removeByIds: () => {},
      clear: () => {},
      get usingMemoryFallback() {
        return fallback;
      },
    };
    const ledger = new WordsLedger({ words: new Words(), repo, queue });
    ledger.start();
    repo.emit([makeDoc("apple")]);

    ledger.recordReview("apple", 3, { inputTimeSeconds: 1 });

    expect(ledger.getStatus().storageFailed).toBe(true);
  });
});

describe("WordsLedger 词库命令", () => {
  useConsoleSpy("error");

  it("删除单词时清理其队列条目并刷新计数", async () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 1 });

    await ledger.deleteWord("apple");

    expect(repo.deleted).toEqual(["id-apple"]);
    expect(queue.load()).toHaveLength(0);
    expect(ledger.getStatus().pendingCount).toBe(0);
  });

  it("更新释义先改内存再写库", async () => {
    const { repo, words, ledger } = setup();
    repo.emit([makeDoc("apple")]);

    await ledger.updateTranslations([
      {
        word: "apple",
        senses: [{ pos: "n.", chinese: "苹果", english: "a round fruit" }],
        sources: [],
      },
    ]);

    expect(words.getTranslation("apple")).toBe("n. a round fruit — 苹果");
    expect(repo.operations[0]).toEqual([
      {
        type: "update",
        wordId: "id-apple",
        fields: { translation: "n. a round fruit — 苹果", sources: [] },
      },
    ]);
  });

  it("更新释义时同时写入来源", async () => {
    const { repo, words, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    const sources = [
      {
        senseIndex: 0,
        kind: "wikipedia" as const,
        url: "https://en.wikipedia.org/?curid=1",
        excerpt: "an apple a day",
      },
    ];

    await ledger.updateTranslations([
      {
        word: "apple",
        senses: [{ pos: "n.", chinese: "苹果", english: "a round fruit" }],
        sources,
      },
    ]);

    expect(words.getWordData("apple")?.sources).toEqual(sources);
    expect(repo.operations[0]).toEqual([
      {
        type: "update",
        wordId: "id-apple",
        fields: { translation: "n. a round fruit — 苹果", sources },
      },
    ]);
  });

  it("重置练习记录时清空队列并回到 new", async () => {
    const { repo, queue, words, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 2 });

    await ledger.resetPracticeRecords();

    expect(words.getWordData("apple")!.memory.state).toBe("new");
    expect(words.getWordData("apple")!.memory.reps).toBe(0);
    expect(queue.load()).toHaveLength(0);
    expect(ledger.getStatus().pendingCount).toBe(0);
    expect(repo.operations[0][0]).toMatchObject({
      type: "update",
      wordId: "id-apple",
    });
  });

  it("重置练习记录会等待进行中的同步落地后再写库", async () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 1 });

    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const writes: string[] = [];
    repo.commitWordOperations = async (operations) => {
      const isReset = operations.every(
        (operation) =>
          operation.type === "update" &&
          (operation.fields as { reviews?: unknown[] }).reviews?.length === 0,
      );
      writes.push(isReset ? "reset" : "attempt");
      if (!isReset) await syncGate;
    };

    const syncing = ledger.sync();
    const resetting = ledger.resetPracticeRecords();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(writes).toEqual(["attempt"]);
    expect(queue.load()).toHaveLength(1);

    const during = ledger.sync();

    releaseSync();
    await Promise.all([syncing, resetting, during]);

    expect(writes).toEqual(["attempt", "reset"]);
    expect(queue.load()).toHaveLength(0);
  });

  it("重置写库失败时旧队列已清空，不会被下一次同步写回", async () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 2 });

    repo.failure = { code: "not-found" };
    await expect(ledger.resetPracticeRecords()).rejects.toThrow();
    repo.failure = null;

    expect(queue.load()).toHaveLength(0);

    await ledger.sync();

    expect(repo.operations).toHaveLength(0);
  });

  it("重置写库期间新记下的复习不会被收尾清队列丢掉", async () => {
    const { repo, queue, ledger } = setup();
    repo.emit([makeDoc("apple")]);
    ledger.recordReview("apple", 3, { inputTimeSeconds: 2 });

    repo.onCommit = () => {
      ledger.recordReview("apple", 1, { inputTimeSeconds: 1 });
    };

    await ledger.resetPracticeRecords();

    repo.onCommit = null;
    expect(queue.load()).toHaveLength(1);
    expect(queue.get("id-apple")!.data.reviews).toHaveLength(1);
  });

  it("未登录时写命令抛出未登录错误", async () => {
    const ledger = new WordsLedger({
      words: new Words(),
      repo: null,
      queue: createNoopQueueStorage(),
    });

    await expect(
      ledger.addWord("apple", [{ pos: "n.", chinese: "苹果", english: "a round fruit" }], []),
    ).rejects.toThrow();
    await expect(ledger.deleteWord("apple")).rejects.toThrow();
    await expect(ledger.resetPracticeRecords()).rejects.toThrow();
  });
});
