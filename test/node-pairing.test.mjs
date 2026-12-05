import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fix-fixture.mjs";

const clientKey = Buffer.alloc(91, 7).toString("base64");

test("a gateway mints a one-time client code that only a client can claim", async () => {
  const f = await fixture();
  try {
    assert.equal(
      (await f.send("/pairings/client-code", "POST", {}, f.host.access_token))
        .status,
      403,
    );
    assert.equal(
      (await f.send("/pairings/client-code", "POST", {})).status,
      401,
    );
    const minted = await f.send(
      "/pairings/client-code",
      "POST",
      {},
      f.gateway.access_token,
    );
    assert.equal(minted.status, 201);
    const { pairing_code, role } = await minted.json();
    assert.equal(role, "client");
    const asGateway = await f.send("/pairings/claim", "POST", {
      role: "gateway",
      pairing_code,
      device_name: "intruder",
    });
    assert.equal(asGateway.status, 401, "the gateway slot is already taken");
    const claimed = await f.send("/pairings/claim", "POST", {
      role: "client",
      pairing_code,
      device_name: "re-paired phone",
    });
    assert.equal(claimed.status, 200);
    assert.equal((await claimed.json()).role, "client");
    assert.equal(
      (
        await f.send("/pairings/claim", "POST", {
          role: "client",
          pairing_code,
          device_name: "again",
        })
      ).status,
      401,
    );
    for (let i = 1; i < 5; i++)
      assert.equal(
        (
          await f.send(
            "/pairings/client-code",
            "POST",
            {},
            f.gateway.access_token,
          )
        ).status,
        201,
      );
    assert.equal(
      (
        await f.send(
          "/pairings/client-code",
          "POST",
          {},
          f.gateway.access_token,
        )
      ).status,
      429,
    );
  } finally {
    await f.close();
  }
});

test("a re-pairing request is relayed to the gateway and answered sealed", async () => {
  const f = await fixture();
  try {
    const valid = {
      gateway_id: f.gateway.device_id,
      target_url: "https://node-b.example/v1",
      target_node_id: "bbbbbbbb-0000-4000-8000-000000000002",
      client_key: clientKey,
    };
    assert.equal(
      (
        await f.send(
          "/node-pairing-requests",
          "POST",
          valid,
          f.gateway.access_token,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await f.send(
          "/node-pairing-requests",
          "POST",
          { ...valid, target_url: 42 },
          f.host.access_token,
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await f.send(
          "/node-pairing-requests",
          "POST",
          { ...valid, gateway_id: f.host.device_id },
          f.host.access_token,
        )
      ).status,
      404,
    );
    const created = await f.send(
      "/node-pairing-requests",
      "POST",
      valid,
      f.host.access_token,
    );
    assert.equal(created.status, 201);
    const { request_id } = await created.json();

    const listPath = `/gateways/${f.gateway.device_id}/node-pairing-requests`;
    assert.equal(
      (await f.send(listPath, "GET", undefined, f.host.access_token)).status,
      403,
    );
    const listed = await (
      await f.send(listPath, "GET", undefined, f.gateway.access_token)
    ).json();
    assert.equal(listed.items.length, 1);
    assert.deepEqual(listed.items[0], {
      request_id,
      target_url: valid.target_url,
      target_node_id: valid.target_node_id,
      client_key: clientKey,
      client_name: "client",
      expires_at: listed.items[0].expires_at,
    });

    const other = await f.pair("client");
    const read = (token) =>
      f.send(`/node-pairing-requests/${request_id}`, "GET", undefined, token);
    assert.equal(
      (await read(other.access_token)).status,
      404,
      "another phone cannot read it",
    );
    assert.equal(
      (await (await read(f.host.access_token)).json()).status,
      "pending",
    );

    const answer = (body) =>
      f.send(
        `${listPath}/${request_id}/result`,
        "POST",
        body,
        f.gateway.access_token,
      );
    assert.equal(
      (await answer({ sealed_code: "x", failure: "node_unknown" })).status,
      400,
    );
    assert.equal(
      (await answer({ sealed_code: "sealed-ciphertext" })).status,
      200,
    );
    assert.equal((await answer({ failure: "node_unknown" })).status, 409);
    const done = await (await read(f.host.access_token)).json();
    assert.equal(done.status, "fulfilled");
    assert.equal(done.sealed_code, "sealed-ciphertext");
    assert.equal(
      (
        await (
          await f.send(listPath, "GET", undefined, f.gateway.access_token)
        ).json()
      ).items.length,
      0,
    );

    const expired = (
      await (
        await f.send(
          "/node-pairing-requests",
          "POST",
          valid,
          f.host.access_token,
        )
      ).json()
    ).request_id;
    await f.age("node-pairing", expired, { expires_ms: Date.now() - 1000 });
    const late = await f.send(
      `/node-pairing-requests/${expired}`,
      "GET",
      undefined,
      f.host.access_token,
    );
    assert.equal((await late.json()).status, "expired");
    // The refused request for a non-gateway above counted too: five attempts an hour,
    // of which three were used above.
    assert.equal(
      (
        await f.send(
          "/node-pairing-requests",
          "POST",
          valid,
          f.host.access_token,
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await f.send(
          "/node-pairing-requests",
          "POST",
          valid,
          f.host.access_token,
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await f.send(
          "/node-pairing-requests",
          "POST",
          valid,
          f.host.access_token,
        )
      ).status,
      429,
    );
  } finally {
    await f.close();
  }
});

test("capabilities name the node stably and advertise node_pairing_v1", async () => {
  const f = await fixture();
  try {
    const read = async () => (await f.send("/capabilities")).json();
    const first = await read();
    assert.equal(first.node_pairing_v1, true);
    assert.match(
      first.node_id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    await f.restart();
    assert.equal((await read()).node_id, first.node_id);
  } finally {
    await f.close();
  }
});

test("a re-paired phone retires its lost pairing on push registration", async () => {
  const f = await fixture({
    bindings: { PUSH_ALLOWED_HOSTS: "relay.example" },
    upstream: async () => new Response(null, { status: 202 }),
  });
  try {
    const other = await f.pair("client");
    const register = async (token, endpoint) =>
      assert.equal(
        (
          await f.send(
            "/devices/self/push-endpoint",
            "PUT",
            { endpoint },
            token,
          )
        ).status,
        200,
      );
    await register(f.host.access_token, "https://relay.example/v1/w/phone-one");
    await register(other.access_token, "https://relay.example/v1/w/phone-two");
    const repaired = await f.pair("client");
    await register(
      repaired.access_token,
      "https://relay.example/v1/w/phone-one",
    );

    assert.equal(
      (await f.send("/clients", "GET", undefined, f.host.access_token)).status,
      401,
      "the lost pairing of the same phone is retired",
    );
    const clients = await (
      await f.send("/clients", "GET", undefined, repaired.access_token)
    ).json();
    const state = Object.fromEntries(clients.items.map((c) => [c.id, c.state]));
    assert.equal(state[f.host.device_id], "revoked");
    assert.equal(state[other.device_id], "active");
    assert.equal(state[repaired.device_id], "active");
  } finally {
    await f.close();
  }
});
