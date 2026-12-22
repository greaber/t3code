import {
  AuthOrchestrationOperateScope,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadSuggestion from "./ThreadSuggestion.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "threadSuggestions",
  Effect.fnUntraced(function* (handlers) {
    const context = yield* Effect.context<
      ThreadManagement.ThreadManagementService | SecureRandom.SecureRandom
    >();

    return handlers.handle(
      "set",
      Effect.fn("environment.threadSuggestions.set")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
        yield* ThreadSuggestion.setThreadSuggestion(
          args.params.threadId,
          args.payload.suggestion,
        ).pipe(
          Effect.provideContext(context),
          traceLocalHandlerWork,
          Effect.catch(
            Effect.fnUntraced(function* (error) {
              if (error._tag === "ThreadSuggestionRefusedError") {
                return yield* new EnvironmentHttpBadRequestError({ message: error.message });
              }
              if (error._tag === "ThreadSuggestionThreadNotFoundError") {
                return yield* failEnvironmentNotFound("thread_not_found");
              }
              return yield* failEnvironmentInternal("internal_error", error);
            }),
          ),
        );
      }),
    );
  }),
);
