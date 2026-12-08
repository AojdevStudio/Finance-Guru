import type { SimpleFinClient } from "./client";
import type {
  SfinAccount,
  SfinAccountSet,
  SfinAccountsQuery,
  SfinTransaction,
} from "./types";

/** Bridge warns at 45 days and hard-caps a single request at 90. Stay under the warning. */
export const WINDOW_SECONDS = 44 * 24 * 60 * 60;

export type DateWindow = {
  startDate: number;
  endDate?: number;
};

export function dateWindows(startDate: number, now: number): DateWindow[] {
  if (now <= startDate) {
    return [{ startDate }];
  }
  const windows: DateWindow[] = [];
  let cursor = startDate;
  while (cursor + WINDOW_SECONDS < now) {
    const endDate = cursor + WINDOW_SECONDS;
    windows.push({ startDate: cursor, endDate });
    cursor = endDate;
  }
  windows.push({ startDate: cursor });
  return windows;
}

/** SimpleFIN marks pending items with `pending: true` or a zero `posted` timestamp. */
function isPendingTransaction(txn: SfinTransaction): boolean {
  return txn.pending === true || txn.posted <= 0;
}

/** A later copy wins, except a pending or unposted copy never replaces a posted one. */
function keepsEarlierCopy(
  earlier: SfinTransaction,
  later: SfinTransaction,
): boolean {
  return !isPendingTransaction(earlier) && isPendingTransaction(later);
}

export function mergeAccountSets(pages: SfinAccountSet[]): SfinAccountSet {
  const accounts = new Map<
    string,
    { account: SfinAccount; transactions: Map<string, SfinTransaction> }
  >();
  for (const page of pages) {
    for (const account of page.accounts ?? []) {
      const transactions =
        accounts.get(account.id)?.transactions ??
        new Map<string, SfinTransaction>();
      for (const txn of account.transactions ?? []) {
        const earlier = transactions.get(txn.id);
        if (earlier === undefined || !keepsEarlierCopy(earlier, txn)) {
          transactions.set(txn.id, txn);
        }
      }
      accounts.set(account.id, { account, transactions });
    }
  }
  const lastWithConnections = pages.findLast((page) => page.connections !== undefined);
  return {
    errors: pages.flatMap((page) => page.errors),
    errlist: pages.flatMap((page) => page.errlist ?? []),
    // oxlint-disable-next-line no-map-spread -- builds new account objects so the fetched pages stay unchanged.
    accounts: [...accounts.values()].map(({ account, transactions }) => ({
      ...account,
      transactions: [...transactions.values()],
    })),
    ...(lastWithConnections?.connections === undefined
      ? {}
      : { connections: lastWithConnections.connections }),
  };
}

export async function fetchAccountHistory(
  client: Pick<SimpleFinClient, "fetchAccounts">,
  query: Pick<SfinAccountsQuery, "startDate" | "pending">,
  now: number,
  onWindow?: (index: number, total: number, window: DateWindow) => void,
): Promise<SfinAccountSet> {
  if (query.startDate === undefined) {
    throw new Error("startDate is required to page SimpleFIN history");
  }
  const windows = dateWindows(query.startDate, now);
  const pages: SfinAccountSet[] = [];
  for (const [index, window] of windows.entries()) {
    onWindow?.(index, windows.length, window);
    const pageQuery: SfinAccountsQuery = {
      startDate: window.startDate,
      pending: query.pending,
    };
    if (window.endDate !== undefined) {
      pageQuery.endDate = window.endDate;
    }
    // oxlint-disable-next-line no-await-in-loop -- windows run in order so paging stops at the first quota warning.
    const page = await client.fetchAccounts(pageQuery);
    pages.push(
      query.pending === false
        ? {
            ...page,
            // oxlint-disable-next-line no-map-spread -- strips unposted rows before merging so they cannot hide posted copies.
            accounts: (page.accounts ?? []).map((account) => ({
              ...account,
              transactions: (account.transactions ?? []).filter(
                (txn) => !isPendingTransaction(txn),
              ),
            })),
          }
        : page,
    );
    // Bridge reports quota warnings here, and more requests past a warning disable the token.
    if (page.errors.length > 0 || (page.errlist?.length ?? 0) > 0) {
      break;
    }
  }
  return mergeAccountSets(pages);
}
