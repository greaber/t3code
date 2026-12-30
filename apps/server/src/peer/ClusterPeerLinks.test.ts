import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, it } from "@effect/vitest";

import { listClusterPeers, resolveClusterHubUrl, runClusterNodeExec } from "./ClusterPeerLinks.ts";

describe("ClusterPeerLinks", () => {
  it("accepts loopback HTTP origins and rejects remote or non-HTTP URLs", () => {
    expect(resolveClusterHubUrl({})).toBeNull();
    expect(resolveClusterHubUrl({ T3CODE_CLUSTER_HUB_URL: "http://127.0.0.1:4480/" })).toBe(
      "http://127.0.0.1:4480",
    );
    expect(resolveClusterHubUrl({ T3CODE_CLUSTER_HUB_URL: "http://localhost:4480/extra" })).toBe(
      "http://localhost:4480",
    );
    expect(resolveClusterHubUrl({ T3CODE_CLUSTER_HUB_URL: "http://10.0.0.2:4480" })).toBeNull();
    expect(resolveClusterHubUrl({ T3CODE_CLUSTER_HUB_URL: "https://127.0.0.1:4480" })).toBeNull();
  });

  it.effect("projects online and asleep nodes from /_cluster/nodes while skipping self", () =>
    Effect.gen(function* () {
      const selfId = EnvironmentId.make("037fd648-5a96-4db0-bd63-6dde7f282554");
      const j3Id = EnvironmentId.make("11111111-1111-4111-8111-111111111111");
      const macId = EnvironmentId.make("22222222-2222-4222-8222-222222222222");
      const payload = JSON.stringify({
        nodes: [
          {
            node_id: "hetz",
            label: "Hetz",
            environment_id: selfId,
            status: "online",
            last_seen_unix_ms: 1_796_000_000_000,
          },
          {
            node_id: "j3",
            label: "J3 GPU",
            environment_id: j3Id,
            status: "online",
            last_seen_unix_ms: 1_796_000_000_000,
          },
          {
            node_id: "macbook",
            label: "MacBook Pro",
            environment_id: macId,
            status: "asleep",
            last_seen_unix_ms: 1_795_999_000_000,
          },
          {
            node_id: "phone",
            label: "Pixel",
            environment_id: null,
            status: "online",
            last_seen_unix_ms: 1_796_000_000_000,
          },
          {
            node_id: "client-only",
            label: "Client only",
            status: "online",
            exec_enabled: true,
            last_seen_unix_ms: 1_796_000_000_000,
          },
        ],
      });
      const fakeClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(payload, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      );

      const peers = yield* listClusterPeers(fakeClient, selfId, "http://127.0.0.1:4480");
      expect(peers).toHaveLength(2);
      expect(peers[0]?.url).toBe("http://127.0.0.1:4480/nodes/j3");
      expect(peers[0]?.summary.status).toBe("reachable");
      expect(peers[0]?.summary.access).toBe("full-access");
      expect(peers[1]?.url).toBe("http://127.0.0.1:4480/nodes/macbook");
      expect(peers[1]?.summary.status).toBe("unreachable");
      expect(peers[1]?.summary.lastError).toBe("Node is asleep");
    }),
  );

  it.effect("posts remote exec payloads to /_cluster/exec and decodes structured output", () =>
    Effect.gen(function* () {
      let seenUrl = "";
      const fakeClient = HttpClient.make((request) => {
        seenUrl = request.url;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                node_id: "j3",
                exit_code: 0,
                timed_out: false,
                stdout: "gpu-ok\n",
                stderr: "",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          ),
        );
      });
      const result = yield* runClusterNodeExec(fakeClient, "http://127.0.0.1:4480", {
        target: "tag:gpu",
        command: ["nvidia-smi"],
        timeoutSecs: 30,
      });
      expect(seenUrl).toBe("http://127.0.0.1:4480/_cluster/exec");
      expect(result).toEqual({
        nodeId: "j3",
        exitCode: 0,
        timedOut: false,
        stdout: "gpu-ok\n",
        stderr: "",
      });
    }),
  );
});
