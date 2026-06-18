import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { InMemoryOAuthClientsStore } from "./oauth-provider.js";

const root = await mkdtemp(join(tmpdir(), "devspace-oauth-test-"));

try {
  const clientsFile = join(root, "oauth-clients.json");
  const firstStore = new InMemoryOAuthClientsStore(["chatgpt.com"], clientsFile);
  const registered = firstStore.registerClient({
    client_name: "ChatGPT",
    redirect_uris: ["https://chatgpt.com/connector/oauth/test"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });

  const persisted = JSON.parse(await readFile(clientsFile, "utf8"));
  assert.equal(persisted.clients.length, 1);
  assert.equal(persisted.clients[0].client_id, registered.client_id);

  const secondStore = new InMemoryOAuthClientsStore(["chatgpt.com"], clientsFile);
  assert.deepEqual(secondStore.getClient(registered.client_id), registered);

  const restrictedStore = new InMemoryOAuthClientsStore(["example.com"], clientsFile);
  assert.equal(restrictedStore.getClient(registered.client_id), undefined);
} finally {
  await rm(root, { recursive: true, force: true });
}
