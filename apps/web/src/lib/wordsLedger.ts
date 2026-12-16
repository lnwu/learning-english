import { tNow } from "@/lib/i18n";
import { mergeSnapshotIntoStore, type Words } from "@/lib/wordsStore";
import { buildWordUpdates, collectStaleQueueItemIds, runWordSync } from "@/lib/wordSync";
import {
  attemptUpdateFields,
  definitionFields,
  practiceFields,
  resetPracticeFields,
} from "@/lib/wordDoc";
import type { WordsRepo } from "@/lib/wordsRepo";
import type { WordSense } from "@/lib/wordSenses";
import type { WordSource } from "@/lib/wordSources";
import type { Rating } from "@/lib/masteryModel";
import type { NewQueueItem, QueueStorage, SyncQueueItem } from "@/lib/queueStorage";
import { createLogger } from "@/lib/log";

const log = createLogger({ mod: "ledger" });

const MAX_SYNC_RETRIES = 3;

export interface WordsLedgerStatus {
  loading: boolean;
  error: string | null;
  syncing: boolean;
  pendingCount: number;
  storageFailed: boolean;
  dataLostCount: number;
}

const INITIAL_WORDS_LEDGER_STATUS: WordsLedgerStatus = Object.freeze({
  loading: true,
  error: null,
  syncing: false,
  pendingCount: 0,
  storageFailed: false,
  dataLostCount: 0,
});

export interface WordsLedgerDeps {
  words: Words;
  repo: WordsRepo | null;
  queue: QueueStorage;
}

type StatusListener = () => void;

const isSameStatus = (a: WordsLedgerStatus, b: WordsLedgerStatus): boolean =>
  a.loading === b.loading &&
  a.error === b.error &&
  a.syncing === b.syncing &&
  a.pendingCount === b.pendingCount &&
  a.storageFailed === b.storageFailed &&
  a.dataLostCount === b.dataLostCount;

export class WordsLedger {
  #words: Words;
  #repo: WordsRepo | null;
  #queue: QueueStorage;
  #status: WordsLedgerStatus = { ...INITIAL_WORDS_LEDGER_STATUS };
  #listeners = new Set<StatusListener>();
  #syncTask: Promise<void> | null = null;
  #resetting = false;
  #wordsLoaded = false;

  constructor(deps: WordsLedgerDeps) {
    this.#words = deps.words;
    this.#repo = deps.repo;
    this.#queue = deps.queue;
  }

  getServerStatus = (): WordsLedgerStatus => INITIAL_WORDS_LEDGER_STATUS;

  getStatus = (): WordsLedgerStatus => this.#status;

  subscribe = (listener: StatusListener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #setStatus(patch: Partial<WordsLedgerStatus>): void {
    const next = { ...this.#status, ...patch };
    if (isSameStatus(next, this.#status)) return;
    this.#status = next;
    this.#listeners.forEach((listener) => listener());
  }

  #pendingCount(): number {
    return new Set(this.#queue.load().map((item) => item.word)).size;
  }

  #addToQueue(item: NewQueueItem): void {
    const queued: SyncQueueItem = {
      ...item,
      id: `${Date.now()}_${Math.random()}`,
      timestamp: Date.now(),
      retryCount: 0,
    };

    const existing = this.#queue.get(queued.wordId);
    if (
      existing &&
      (existing.data.memory.lastReviewAt ?? 0) > (queued.data.memory.lastReviewAt ?? 0)
    ) {
      return;
    }
    this.#queue.save(queued);
  }

  #notifyIfStorageFallback(): void {
    if (!this.#queue.usingMemoryFallback) return;
    this.#setStatus({ storageFailed: true });
  }

  #incrementRetries(ids: string[]): string[] {
    if (ids.length === 0) return [];
    const idSet = new Set(ids);
    const discardedIds: string[] = [];

    for (const item of this.#queue.load()) {
      if (!idSet.has(item.id)) continue;
      const retryCount = item.retryCount + 1;
      if (retryCount >= MAX_SYNC_RETRIES) {
        this.#queue.removeByIds([item.id]);
        discardedIds.push(item.id);
        continue;
      }
      this.#queue.save({ ...item, retryCount });
    }

    return discardedIds;
  }

  #enqueueAttempt(word: string): void {
    const wordId = this.#words.getWordId(word);
    const data = this.#words.getWordData(word);
    if (!wordId || !data) return;

    this.#addToQueue({
      type: "attempt",
      word,
      wordId,
      data: practiceFields(data),
    });
    this.#notifyIfStorageFallback();
    this.#setStatus({ pendingCount: this.#pendingCount() });
  }

  start = (): (() => void) => {
    const repo = this.#repo;
    if (!repo) {
      this.#words.removeAllWords();
      this.#words.clearUserInputs();
      this.#wordsLoaded = false;
      this.#setStatus({ loading: false, error: null, pendingCount: 0 });
      return () => {};
    }

    this.#wordsLoaded = false;
    this.#setStatus({
      loading: true,
      error: null,
      pendingCount: this.#pendingCount(),
    });

    try {
      return repo.subscribeWords({
        onDocs: (docs) => {
          const queue = this.#queue.load();
          const merged = mergeSnapshotIntoStore(
            this.#words,
            { docs },
            queue.map((item) => ({
              wordId: item.wordId,
              data: item.data,
            })),
          );

          const staleIds = collectStaleQueueItemIds(merged, queue);
          if (staleIds.length > 0) {
            this.#queue.removeByIds(staleIds);
          }

          this.#wordsLoaded = true;
          this.#setStatus({
            loading: false,
            error: null,
            pendingCount: this.#pendingCount(),
          });
        },
        onError: (error) => {
          log.error("firestore.error", "Words subscription failed", {}, error);
          this.#setStatus({
            error: tNow("error.loadWordsFailed"),
            loading: false,
          });
        },
      });
    } catch (error) {
      log.error("auth.error", "Firebase Auth failed", {}, error);
      this.#setStatus({ error: tNow("error.authFailed"), loading: false });
      return () => {};
    }
  };

  recordReview = (
    word: string,
    rating: Rating,
    options: { hint?: boolean; inputTimeSeconds?: number } = {},
  ): void => {
    this.#words.recordReview(word, rating, options);
    this.#enqueueAttempt(word);
  };

  sync = async (): Promise<void> => {
    const repo = this.#repo;
    if (!repo) {
      log.warn("sync.batch.failed", "Skipped sync without authenticated user", {
        reason: "unauthenticated",
        skipped: true,
      });
      return;
    }

    if (this.#syncTask) return this.#syncTask;
    if (this.#resetting) return;

    const queue = this.#queue.load();
    if (queue.length === 0) return;

    this.#setStatus({ syncing: true });

    const task = this.#runSync(repo, queue).finally(() => {
      this.#syncTask = null;
      this.#setStatus({ syncing: false });
    });
    this.#syncTask = task;
    return task;
  };

  async #runSync(repo: WordsRepo, queue: SyncQueueItem[]): Promise<void> {
    try {
      const updates = buildWordUpdates(queue);
      const result = await runWordSync({
        entries: Array.from(updates.entries()),
        chunkSize: repo.batchLimit,
        isWordsLoaded: () => this.#wordsLoaded,
        wordExists: (word) => this.#words.hasWord(word),
        writeChunk: async (chunk) => {
          await repo.commitWordOperations(
            chunk.map(([wordId, { data }]) => ({
              type: "update" as const,
              wordId,
              fields: attemptUpdateFields(data),
            })),
          );
        },
        queue: {
          remove: (ids) => this.#queue.removeByIds(ids),
          incrementRetries: (ids) => this.#incrementRetries(ids),
        },
      });

      const patch: Partial<WordsLedgerStatus> = {
        pendingCount: this.#pendingCount(),
      };
      if (result.discarded.length > 0) {
        patch.dataLostCount = this.#status.dataLostCount + 1;
        log.warn("sync.discarded", "Sync queue items discarded after max retries", {
          discardedCount: result.discarded.length,
          committedCount: result.committed.length,
          retriedCount: result.retried.length,
        });
      }
      this.#setStatus(patch);
    } catch (error) {
      log.error("sync.batch.failed", "Sync failed", { pendingCount: this.#pendingCount() }, error);
      this.#setStatus({ pendingCount: this.#pendingCount() });
    }
  }

  addWord = async (word: string, senses: WordSense[], sources: WordSource[]): Promise<string> => {
    const repo = this.#repo;
    if (!repo) {
      throw new Error(tNow("error.notAuthenticated"));
    }

    try {
      return await repo.addWord(word, senses, sources);
    } catch (error) {
      log.error("word.write.failed", "Failed to add word", { op: "add" }, error);
      throw new Error(`${tNow("addWord.addFailed")}${error}`);
    }
  };

  deleteWord = async (word: string): Promise<void> => {
    const repo = this.#repo;
    if (!repo) {
      throw new Error(tNow("error.notAuthenticated"));
    }

    const wordId = this.#words.getWordId(word);
    if (!wordId) {
      throw new Error(tNow("error.wordNotFound"));
    }

    try {
      await repo.deleteWord(wordId);

      const removedIds = this.#queue
        .load()
        .filter((item) => item.wordId === wordId)
        .map((item) => item.id);
      if (removedIds.length > 0) {
        this.#queue.removeByIds(removedIds);
        this.#setStatus({ pendingCount: this.#pendingCount() });
      }
    } catch (error) {
      log.error("word.write.failed", "Failed to delete word", { op: "delete" }, error);
      throw new Error(tNow("error.deleteWordFailed"));
    }
  };

  updateTranslations = async (
    updates: Array<{ word: string; senses: WordSense[]; sources: WordSource[] }>,
  ): Promise<void> => {
    const repo = this.#repo;
    if (!repo) {
      throw new Error(tNow("error.notAuthenticated"));
    }

    if (updates.length === 0) return;

    const entries = updates
      .map(({ word, senses, sources }) => {
        const data = this.#words.getWordData(word);
        const wordId = data?.id;
        if (!data || !wordId) return null;
        return { word, data, wordId, fields: definitionFields(senses, sources) };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    if (entries.length === 0) return;

    try {
      entries.forEach(({ word, data, fields }) => {
        this.#words.setWordData(word, {
          ...data,
          translation: fields.translation,
          sources: fields.sources,
        });
      });

      await repo.commitWordOperations(
        entries.map(({ wordId, fields }) => ({
          type: "update" as const,
          wordId,
          fields,
        })),
      );
    } catch (error) {
      log.error(
        "word.write.failed",
        "Failed to update translations",
        { op: "updateTranslations" },
        error,
      );
      throw new Error(tNow("error.updateTranslationFailed"));
    }
  };

  resetPracticeRecords = async (): Promise<void> => {
    const repo = this.#repo;
    if (!repo) {
      throw new Error(tNow("error.notAuthenticated"));
    }

    this.#resetting = true;
    try {
      if (this.#syncTask) await this.#syncTask;

      // 队列里的旧复习同样属于被删除的数据：写库前清空，失败的写才不会被下一次同步盖回去，
      // 写库期间新记下的复习也不会在收尾清空时被误删。
      this.#queue.clear();
      this.#setStatus({ pendingCount: 0 });

      const resetDocs = this.#words.resetPracticeRecords();

      await repo.commitWordOperations(
        resetDocs.map((data) => ({
          type: "update" as const,
          wordId: data.id,
          fields: resetPracticeFields(Date.now()),
        })),
      );

      this.#setStatus({ pendingCount: this.#pendingCount() });
    } catch (error) {
      log.error("word.write.failed", "Failed to reset practice records", { op: "reset" }, error);
      throw new Error(tNow("error.resetFailed"));
    } finally {
      this.#resetting = false;
    }
  };
}
