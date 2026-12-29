import { renderHook, act } from "@testing-library/react-native";
import { Q } from "@nozbe/watermelondb";
import { englishNativeTranslator, nativeTranslator } from "@drafto/shared/i18n/native";

const mockUnsubscribe = jest.fn();

/** Minimal observable that emits a value synchronously then completes. */
function fakeObservable<T>(value: T) {
  return {
    subscribe(observer: { next: (v: T) => void; error?: (e: unknown) => void }) {
      observer.next(value);
      return { unsubscribe: mockUnsubscribe };
    },
  };
}

/** Minimal observable that errors synchronously. */
function fakeErrorObservable(error: Error) {
  return {
    subscribe(observer: { next?: (v: unknown) => void; error: (e: unknown) => void }) {
      observer.error(error);
      return { unsubscribe: mockUnsubscribe };
    },
  };
}

const mockObserve = jest.fn();
const mockQuery = jest.fn(() => ({ observe: mockObserve }));

jest.mock("@/db", () => ({
  get database() {
    return {
      get: () => ({ query: mockQuery }),
    };
  },
  Note: {},
}));

let mockTranslator = englishNativeTranslator;
jest.mock("@/hooks/use-translation", () => ({ useTranslation: () => mockTranslator }));

// Must import after jest.mock
// eslint-disable-next-line @typescript-eslint/no-require-imports
const searchModule = require("@/hooks/use-search") as typeof import("@/hooks/use-search");
const { useSearch, SEARCH_DEBOUNCE_MS, SEARCH_RESULT_LIMIT } = searchModule;

/** The clauses passed to `collection.query(...)` on the given call. */
function queryArgs(callIndex = 0): unknown[] {
  return mockQuery.mock.calls[callIndex] as unknown as unknown[];
}

/** The `Q.or` clause's conditions on the given call. */
function orConditions(callIndex = 0): unknown[] {
  return (queryArgs(callIndex)[1] as { conditions: unknown[] }).conditions;
}

function advance(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

describe("useSearch", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockObserve.mockReturnValue(fakeObservable([]));
    mockTranslator = englishNativeTranslator;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("debounces for 300 ms and returns at most 50 results", () => {
    expect(SEARCH_DEBOUNCE_MS).toBe(300);
    expect(SEARCH_RESULT_LIMIT).toBe(50);
  });

  it("returns empty results for blank query without scheduling a search", () => {
    const { result } = renderHook(() => useSearch(""));

    expect(result.current.results).toEqual([]);
    expect(result.current.loading).toBe(false);
    expect(jest.getTimerCount()).toBe(0);

    advance(SEARCH_DEBOUNCE_MS);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("returns empty results for whitespace-only query without scheduling a search", () => {
    const { result } = renderHook(() => useSearch("   "));

    expect(result.current.results).toEqual([]);
    expect(result.current.loading).toBe(false);
    expect(jest.getTimerCount()).toBe(0);

    advance(SEARCH_DEBOUNCE_MS);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("does not query until the debounce window has passed", () => {
    renderHook(() => useSearch("hello"));

    expect(mockQuery).not.toHaveBeenCalled();

    advance(SEARCH_DEBOUNCE_MS - 1);
    expect(mockQuery).not.toHaveBeenCalled();

    advance(1);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it("is loading during the debounce window and stops once results arrive", () => {
    const mockNotes = [{ id: "1", title: "Note 1" }];
    mockObserve.mockReturnValue(fakeObservable(mockNotes));

    const { result } = renderHook(() => useSearch("note"));

    expect(result.current.loading).toBe(true);
    expect(result.current.results).toEqual([]);

    advance(SEARCH_DEBOUNCE_MS - 1);
    expect(result.current.loading).toBe(true);

    advance(1);
    expect(result.current.loading).toBe(false);
    expect(result.current.results).toEqual(mockNotes);
  });

  it("queries title, content_text and notebook name", () => {
    renderHook(() => useSearch("hello"));
    advance(SEARCH_DEBOUNCE_MS);

    expect(mockQuery).toHaveBeenCalledTimes(1);

    // First arg is Q.experimentalJoinTables
    expect(queryArgs()[0]).toEqual(Q.experimentalJoinTables(["notebooks"]));

    // Second arg is the Q.or clause with 3 conditions
    const conditions = orConditions();
    expect(conditions).toHaveLength(3);

    // title condition
    expect(conditions[0]).toEqual(Q.where("title", Q.like("%hello%")));

    // body condition goes against the extracted text, not the raw BlockNote JSON
    expect(conditions[1]).toEqual(Q.where("content_text", Q.like("%hello%")));

    // notebook name condition (Q.on join)
    expect(conditions[2]).toEqual(Q.on("notebooks", "name", Q.like("%hello%")));
  });

  it("never matches against the raw content column", () => {
    renderHook(() => useSearch("hello"));
    advance(SEARCH_DEBOUNCE_MS);

    const columns = orConditions().map((condition) => (condition as { left?: string }).left);
    expect(columns).not.toContain("content");
    expect(orConditions()).not.toContainEqual(Q.where("content", Q.like("%hello%")));
  });

  it("sorts by updated_at descending and takes the result limit last", () => {
    renderHook(() => useSearch("hello"));
    advance(SEARCH_DEBOUNCE_MS);

    const args = queryArgs();
    expect(args).toHaveLength(4);
    expect(args[args.length - 2]).toEqual(Q.sortBy("updated_at", Q.desc));
    expect(args[args.length - 1]).toEqual(Q.take(SEARCH_RESULT_LIMIT));
    expect(args[args.length - 1]).toEqual(Q.take(50));
  });

  it("has no is_trashed condition, so trashed notes stay searchable", () => {
    renderHook(() => useSearch("hello"));
    advance(SEARCH_DEBOUNCE_MS);

    expect(JSON.stringify(queryArgs())).not.toContain("is_trashed");
  });

  it("trims the query before matching", () => {
    renderHook(() => useSearch("  hello  "));
    advance(SEARCH_DEBOUNCE_MS);

    expect(orConditions()[0]).toEqual(Q.where("title", Q.like("%hello%")));
  });

  it("runs exactly one query for the last keystroke when typing within the window", () => {
    const { rerender } = renderHook((props: { query: string }) => useSearch(props.query), {
      initialProps: { query: "h" },
    });

    advance(100);
    rerender({ query: "he" });
    advance(100);
    rerender({ query: "hel" });

    advance(SEARCH_DEBOUNCE_MS - 1);
    expect(mockQuery).not.toHaveBeenCalled();

    advance(1);
    expect(mockQuery).toHaveBeenCalledTimes(1);

    const conditions = orConditions();
    expect(conditions[0]).toEqual(Q.where("title", Q.like("%hel%")));
    expect(conditions[1]).toEqual(Q.where("content_text", Q.like("%hel%")));
    expect(conditions[2]).toEqual(Q.on("notebooks", "name", Q.like("%hel%")));
  });

  it("clears the pending timer when the query changes", () => {
    const setTimeoutSpy = jest.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = jest.spyOn(globalThis, "clearTimeout");

    const { rerender } = renderHook((props: { query: string }) => useSearch(props.query), {
      initialProps: { query: "a" },
    });

    const debounceCall = setTimeoutSpy.mock.calls.findIndex(
      ([, delay]) => delay === SEARCH_DEBOUNCE_MS,
    );
    expect(debounceCall).toBeGreaterThanOrEqual(0);
    const firstTimer = setTimeoutSpy.mock.results[debounceCall]?.value as unknown;

    advance(200);
    rerender({ query: "ab" });
    expect(clearTimeoutSpy).toHaveBeenCalledWith(firstTimer);
    expect(jest.getTimerCount()).toBe(1);

    // The first timer would have fired at 300 ms had it not been cleared.
    advance(200);
    expect(mockQuery).not.toHaveBeenCalled();

    advance(100);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(orConditions()[0]).toEqual(Q.where("title", Q.like("%ab%")));

    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  });

  it("runs no query when unmounted before the timer fires", () => {
    const { unmount } = renderHook(() => useSearch("hello"));

    advance(SEARCH_DEBOUNCE_MS - 1);
    unmount();
    advance(SEARCH_DEBOUNCE_MS);

    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockUnsubscribe).not.toHaveBeenCalled();
  });

  it("unsubscribes on unmount after the query ran", () => {
    const { unmount } = renderHook(() => useSearch("hello"));
    advance(SEARCH_DEBOUNCE_MS);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockUnsubscribe).not.toHaveBeenCalled();

    unmount();
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes from the previous query when the query changes", () => {
    const { rerender } = renderHook((props: { query: string }) => useSearch(props.query), {
      initialProps: { query: "first" },
    });
    advance(SEARCH_DEBOUNCE_MS);

    rerender({ query: "second" });
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);

    advance(SEARCH_DEBOUNCE_MS);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(orConditions(1)[0]).toEqual(Q.where("title", Q.like("%second%")));
  });

  it("keeps the running search when only surrounding whitespace changes", () => {
    const { rerender } = renderHook((props: { query: string }) => useSearch(props.query), {
      initialProps: { query: "hel" },
    });
    advance(SEARCH_DEBOUNCE_MS);
    expect(mockQuery).toHaveBeenCalledTimes(1);

    rerender({ query: "hel " });
    advance(SEARCH_DEBOUNCE_MS);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockUnsubscribe).not.toHaveBeenCalled();
  });

  it("returns results from database", () => {
    const mockNotes = [
      { id: "1", title: "Note 1" },
      { id: "2", title: "Note 2" },
    ];
    mockObserve.mockReturnValue(fakeObservable(mockNotes));

    const { result } = renderHook(() => useSearch("note"));
    advance(SEARCH_DEBOUNCE_MS);

    expect(result.current.results).toEqual(mockNotes);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("sets error on query failure", () => {
    mockObserve.mockReturnValue(fakeErrorObservable(new Error("DB error")));

    const { result } = renderHook(() => useSearch("fail"));
    advance(SEARCH_DEBOUNCE_MS);

    expect(result.current.error).toBe("DB error");
    expect(result.current.loading).toBe(false);
  });

  it("falls back to a generic message when the query fails with a non-Error", () => {
    mockObserve.mockReturnValue({
      subscribe(observer: { error: (e: unknown) => void }) {
        observer.error("boom");
        return { unsubscribe: mockUnsubscribe };
      },
    });

    const { result } = renderHook(() => useSearch("fail"));
    advance(SEARCH_DEBOUNCE_MS);

    expect(result.current.error).toBe("Failed to search notes");
    expect(result.current.loading).toBe(false);
  });

  it("resets results when query becomes empty", () => {
    const mockNotes = [{ id: "1", title: "Note 1" }];
    mockObserve.mockReturnValue(fakeObservable(mockNotes));

    const { result, rerender } = renderHook((props: { query: string }) => useSearch(props.query), {
      initialProps: { query: "test" },
    });
    advance(SEARCH_DEBOUNCE_MS);

    expect(result.current.results).toEqual(mockNotes);

    rerender({ query: "" });

    expect(result.current.results).toEqual([]);
    expect(result.current.loading).toBe(false);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it("clears immediately and drops the pending search when the query is blanked mid-window", () => {
    const { result, rerender } = renderHook((props: { query: string }) => useSearch(props.query), {
      initialProps: { query: "hel" },
    });

    advance(100);
    expect(result.current.loading).toBe(true);

    rerender({ query: "" });

    expect(result.current.loading).toBe(false);
    expect(result.current.results).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);

    advance(SEARCH_DEBOUNCE_MS);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  describe("for the title an untitled note is shown with", () => {
    const untitledCondition = Q.where("title", Q.oneOf(["Untitled", ""]));

    it("adds the untitled notes in Polish", () => {
      mockTranslator = nativeTranslator("pl");
      renderHook(() => useSearch("BEZ TYTUŁU"));
      advance(SEARCH_DEBOUNCE_MS);

      expect(orConditions()).toHaveLength(4);
      expect(orConditions()[3]).toEqual(untitledCondition);
    });

    it("adds nothing in Polish for any other text", () => {
      mockTranslator = nativeTranslator("pl");
      renderHook(() => useSearch("zakupy"));
      advance(SEARCH_DEBOUNCE_MS);

      expect(orConditions()).toHaveLength(3);
    });

    it("adds nothing in English", () => {
      renderHook(() => useSearch("Bez tytułu"));
      advance(SEARCH_DEBOUNCE_MS);

      expect(orConditions()).toHaveLength(3);
    });

    it("searches again in the new language after a language change", () => {
      const { rerender } = renderHook((props: { query: string }) => useSearch(props.query), {
        initialProps: { query: "bez" },
      });
      advance(SEARCH_DEBOUNCE_MS);
      expect(orConditions(0)).toHaveLength(3);

      mockTranslator = nativeTranslator("pl");
      rerender({ query: "bez" });
      advance(SEARCH_DEBOUNCE_MS);

      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(orConditions(1)).toContainEqual(untitledCondition);
      expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
    });
  });
});
