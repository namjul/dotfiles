import { type Result } from "@gordonb/result/result";

export function fail(message: string | Error): never {
  const error = typeof message === "string" ? new Error(message) : message;
  Error.captureStackTrace?.(error, fail);
  throw error;
}

interface Assert {
  (condition: unknown, message?: string): asserts condition;
  result<T extends Result<unknown, unknown>>(result: T): void;
}

function assertImpl(
  condition: unknown,
  message: string = "Condition not met",
): asserts condition {
  if (!condition) {
    // Break into an attached debugger before the assertion throws.
    // deno-lint-ignore no-debugger
    debugger;
    fail(message);
  }
}

export const serializeAssertError = (value: unknown): unknown => {
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  return value;
};

export const assert: Assert = Object.assign(assertImpl, {
  result<T extends Result<unknown, unknown>>(result: T): void {
    if (!result.ok) {
      assertImpl(
        result.ok,
        JSON.stringify(result.error, (_key, nested) => serializeAssertError(nested)),
      );
    }
  },
});

export function assertNever(value: never): never {
  return fail(`Expected ${value} to be unreachable`);
}
