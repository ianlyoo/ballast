// What a failure was, as a short code safe to log, store and show. Upstream error text (RPC bodies, provider
// responses, request URLs that may carry credentials) never leaves this function.
//   refusal:<ErrorName>  the contract refused (decoded from our own ABI)
//   rpc:<what>           the node or network failed; the call's outcome is unknown, not refused
//   <code>               one of our own CodedError codes
//   internal             anything else
import { BaseError, ContractFunctionRevertedError, HttpRequestError, RpcRequestError, TimeoutError, WaitForTransactionReceiptTimeoutError } from 'viem';

export class CodedError extends Error {
  constructor(public code: string, detail?: string) { super(detail ? `${code}: ${detail}` : code); this.name = 'CodedError'; }
}

export type Failure = { kind: 'refusal'; name: string; code: string } | { kind: 'rpc'; code: string } | { kind: 'other'; code: string };

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function classify(e: unknown): Failure {
  if (e instanceof CodedError) return { kind: 'other', code: e.code };
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (rev) {
      const name = rev.data?.errorName && NAME.test(rev.data.errorName) ? rev.data.errorName : 'unknown';
      return { kind: 'refusal', name, code: `refusal:${name}` };
    }
    if (e.walk((x) => x instanceof WaitForTransactionReceiptTimeoutError)) return { kind: 'rpc', code: 'rpc:receipt_timeout' };
    if (e.walk((x) => x instanceof TimeoutError)) return { kind: 'rpc', code: 'rpc:timeout' };
    const http = e.walk((x) => x instanceof HttpRequestError) as HttpRequestError | null;
    if (http) return { kind: 'rpc', code: http.status ? `rpc:http_${http.status}` : 'rpc:unreachable' };
    const rpc = e.walk((x) => x instanceof RpcRequestError) as RpcRequestError | null;
    if (rpc) return { kind: 'rpc', code: `rpc:error_${Number(rpc.code) || 0}` };
  }
  return { kind: 'other', code: 'internal' };
}

export const errorCode = (e: unknown) => classify(e).code;

/// A broadcast the node answered with a refusal (a JSON-RPC error), so it does not hold that transaction. Not a
/// lost answer (a timeout or a dropped connection: it may hold it), and not "already known" (it does).
export const nodeRefused = (e: unknown): boolean =>
  e instanceof BaseError && !!e.walk((x) => x instanceof RpcRequestError) && !/already known|known transaction/i.test(e.message);
