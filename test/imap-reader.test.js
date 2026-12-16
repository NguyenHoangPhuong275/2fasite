import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import * as config from "../api/_mail/config.js";
import { GuardedImapClient } from "../api/_mail/imap-client.js";
import { ImapPool } from "../api/_mail/imap-pool.js";
import * as imapReader from "../api/_mail/imap-reader.js";

function formatImapDate(ms) {
  const d = new Date(ms);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mon = months[d.getUTCMonth()];
  const yyyy = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${dd}-${mon}-${yyyy} ${hh}:${mm}:${ss} +0000`;
}

async function startFakeImapServer({ uidValidity = "42", messages = [] }) {
  const commands = [];
  let connections = 0;

  const server = net.createServer((socket) => {
    connections += 1;
    socket.write("* OK Fake IMAP4rev1 ready\r\n");
    let buf = "";

    socket.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const space = line.indexOf(" ");
        const tag = line.slice(0, space);
        const cmd = line.slice(space + 1);
        commands.push(cmd);

        if (cmd.startsWith("LOGIN ")) {
          socket.write(`${tag} OK LOGIN completed\r\n`);
        } else if (cmd === "EXAMINE INBOX") {
          socket.write(`* ${messages.length} EXISTS\r\n`);
          socket.write(`* OK [UIDVALIDITY ${uidValidity}] UIDs valid\r\n`);
          socket.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        } else if (cmd.startsWith("UID SEARCH ")) {
          const uids = messages.map((m) => m.uid).join(" ");
          socket.write(`* SEARCH ${uids}\r\n`);
          socket.write(`${tag} OK SEARCH completed\r\n`);
        } else if (cmd.startsWith("UID FETCH ")) {
          const match = /^UID FETCH ([^\s]+) (.+)$/.exec(cmd);
          const wanted = new Set(match[1].split(",").map((s) => Number.parseInt(s, 10)));
          const spec = match[2];
          let seq = 1;
          for (const m of messages) {
            if (!wanted.has(m.uid)) continue;
            const raw = Buffer.from(m.raw, "utf8");
            if (spec.includes("HEADER.FIELDS")) {
              const hdrs = Buffer.from(m.headers, "utf8");
              socket.write(
                `* ${seq} FETCH (UID ${m.uid} INTERNALDATE "${m.internalDate}" RFC822.SIZE ${raw.length} BODY[HEADER.FIELDS (From)] {${hdrs.length}}\r\n`,
              );
              socket.write(hdrs);
              socket.write(")\r\n");
            } else {
              socket.write(`* ${seq} FETCH (UID ${m.uid} BODY[]<0> {${raw.length}}\r\n`);
              socket.write(raw);
              socket.write(")\r\n");
            }
            seq += 1;
          }
          socket.write(`${tag} OK FETCH completed\r\n`);
        } else if (cmd === "NOOP") {
          socket.write(`${tag} OK NOOP completed\r\n`);
        } else if (cmd === "LOGOUT") {
          socket.write("* BYE Logging out\r\n");
          socket.write(`${tag} OK LOGOUT completed\r\n`);
          socket.end();
        } else {
          socket.write(`${tag} BAD Unknown command\r\n`);
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const connectFn = async (creds, deadlineMs) => {
    const socket = await new Promise((resolve, reject) => {
      const s = net.connect({ host: "127.0.0.1", port }, () => resolve(s));
      s.once("error", reject);
    });
    const client = new GuardedImapClient(socket);
    await client.readLine(deadlineMs);
    await client.login(creds.user, creds.password, deadlineMs);
    return client;
  };

  return {
    port,
    commands,
    getConnections: () => connections,
    connectFn,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("iCloud IMAP reader uses EXAMINE, caches header OTP by UIDVALIDITY, pools connection, and rejects stale mail", async () => {
  const now = Date.now();
  const freshHeader = [
    "From: Higgsfield <noreply@higgsfield.ai>",
    "To: reader@icloud.com",
    "Subject: 702017 is your verification code",
    `Date: ${new Date(now - 5000).toUTCString()}`,
    "",
  ].join("\r\n");
  const otherHeader = [
    "From: Other <noreply@example.com>",
    "To: reader@icloud.com",
    "Subject: Welcome",
    "",
  ].join("\r\n");
  const staleHeader = [
    "From: Higgsfield <noreply@higgsfield.ai>",
    "To: reader@icloud.com",
    "Subject: 099304 is your verification code",
    `Date: ${new Date(now - 20 * 60 * 1000).toUTCString()}`,
    "",
  ].join("\r\n");

  const messages = [
    { uid: 200, internalDate: formatImapDate(now - 2000), headers: otherHeader, raw: `${otherHeader}\r\nHello` },
    { uid: 199, internalDate: formatImapDate(now - 5000), headers: freshHeader, raw: `${freshHeader}\r\nCode 702017` },
    { uid: 198, internalDate: formatImapDate(now - 20 * 60 * 1000), headers: staleHeader, raw: `${staleHeader}\r\nCode 099304` },
  ];

  const fake = await startFakeImapServer({ messages });
  const pool = new ImapPool({ capacity: 2, idleSeconds: 300, connectFn: fake.connectFn });

  const prev = {
    DEFAULT_HOST: process.env.DEFAULT_HOST,
    DEFAULT_PORT: process.env.DEFAULT_PORT,
    DEFAULT_USER: process.env.DEFAULT_USER,
    DEFAULT_PASS: process.env.DEFAULT_PASS,
  };
  config.setEnvFilePath(path.join(config.PROJECT_ROOT, "__nonexistent_imap_test.env"));
  process.env.DEFAULT_HOST = "127.0.0.1";
  process.env.DEFAULT_PORT = String(fake.port);
  process.env.DEFAULT_USER = "vault@icloud.com";
  process.env.DEFAULT_PASS = "app-pass";

  try {
    const first = await imapReader.latestOtp("reader@icloud.com", { pool });
    const second = await imapReader.latestOtp("reader@icloud.com", { pool });

    assert.equal(first.found, true);
    assert.equal(first.otp, "702017");
    assert.equal(second.otp, "702017");
    assert.equal(fake.getConnections(), 1, "pooled IMAP connection should be reused");
    assert.ok(fake.commands.includes("EXAMINE INBOX"));
    assert.equal(
      fake.commands.filter((c) => c.startsWith("UID FETCH ")).length,
      1,
      "subject OTP fast-path skips body fetch and caches UID 200 & 199",
    );

    // Body-fetch fallback when subject has no OTP
    messages.unshift({
      uid: 201,
      internalDate: formatImapDate(now - 1000),
      headers: [
        "From: Higgsfield <noreply@higgsfield.ai>",
        "To: reader@icloud.com",
        "Subject: Verification code",
        "",
      ].join("\r\n"),
      raw: [
        "From: Higgsfield <noreply@higgsfield.ai>",
        "To: reader@icloud.com",
        "Subject: Verification code",
        "",
        "Your verification code: 012345.",
      ].join("\r\n"),
    });
    const bodyResult = await imapReader.latestOtp("reader@icloud.com", { pool });
    assert.equal(bodyResult.found, true);
    assert.equal(bodyResult.otp, "012345");
  } finally {
    pool.close();
    await fake.close();
    config.setEnvFilePath(null);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("GuardedImapClient handles fragmented chunk reads and ImapPool sweeps expired idle sockets", async () => {
  const server = net.createServer((socket) => {
    // Fragment greeting and literal across tiny TCP chunks
    socket.write("* OK ");
    setTimeout(() => socket.write("Ready\r\n"), 5);
    socket.on("data", (chunk) => {
      const cmd = chunk.toString("latin1");
      if (cmd.includes("EXAMINE")) {
        const tag = cmd.split(" ")[0];
        const parts = ["* 1 ", "EXISTS\r\n* OK [UIDVALIDITY 7", "]\r\n", `${tag} OK done\r\n`];
        parts.forEach((p, i) => setTimeout(() => socket.write(p), i * 5));
      } else if (cmd.includes("LOGOUT")) {
        const tag = cmd.split(" ")[0];
        socket.end(`* BYE\r\n${tag} OK\r\n`);
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  let loggedOut = false;

  const connectFn = async (_creds, deadlineMs) => {
    const sock = await new Promise((resolve, reject) => {
      const s = net.connect({ host: "127.0.0.1", port }, () => resolve(s));
      s.once("error", reject);
    });
    const client = new GuardedImapClient(sock);
    const origLogout = client.logout.bind(client);
    client.logout = async (...args) => {
      loggedOut = true;
      return origLogout(...args);
    };
    await client.readLine(deadlineMs);
    return client;
  };

  const pool = new ImapPool({ capacity: 1, idleSeconds: 0.08, connectFn });
  try {
    const deadlineMs = performance.now() + 3000;
    const info = await pool.withSession(
      { host: "127.0.0.1", port, user: "u", password: "p" },
      deadlineMs,
      (client) => client.examineInbox(deadlineMs),
    );
    assert.equal(info.exists, 1);
    assert.equal(info.uidValidity, "7");

    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(loggedOut, true, "expired idle IMAP session should be proactively swept");
  } finally {
    pool.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("iCloud IMAP reader isolates Higgsfield and Muse caches on the same pooled connection", async () => {
  const now = Date.now();
  const hfHeader = [
    "From: Higgsfield <noreply@higgsfield.ai>",
    "To: reader@icloud.com",
    "Subject: 111222 is your verification code",
    `Date: ${new Date(now - 5000).toUTCString()}`,
    "",
  ].join("\r\n");
  const museHeader = [
    "From: Muse <noreply@mail.muse.ai>",
    "To: reader@icloud.com",
    "Subject: 654321 is your Muse verification code",
    `Date: ${new Date(now - 3000).toUTCString()}`,
    "",
  ].join("\r\n");

  const messages = [
    { uid: 302, internalDate: formatImapDate(now - 3000), headers: museHeader, raw: `${museHeader}\r\nCode 654321` },
    { uid: 301, internalDate: formatImapDate(now - 5000), headers: hfHeader, raw: `${hfHeader}\r\nCode 111222` },
  ];

  const fake = await startFakeImapServer({ messages });
  const pool = new ImapPool({ capacity: 2, idleSeconds: 300, connectFn: fake.connectFn });

  const prev = {
    DEFAULT_HOST: process.env.DEFAULT_HOST,
    DEFAULT_PORT: process.env.DEFAULT_PORT,
    DEFAULT_USER: process.env.DEFAULT_USER,
    DEFAULT_PASS: process.env.DEFAULT_PASS,
  };
  config.setEnvFilePath(path.join(config.PROJECT_ROOT, "__nonexistent_imap_muse_test.env"));
  process.env.DEFAULT_HOST = "127.0.0.1";
  process.env.DEFAULT_PORT = String(fake.port);
  process.env.DEFAULT_USER = "vault@icloud.com";
  process.env.DEFAULT_PASS = "app-pass";

  try {
    const hf = await imapReader.latestOtp("reader@icloud.com", { pool, provider: "higgsfield" });
    const muse = await imapReader.latestOtp("reader@icloud.com", { pool, provider: "muse" });
    const hfAgain = await imapReader.latestOtp("reader@icloud.com", { pool, provider: "higgsfield" });

    assert.equal(hf.found, true);
    assert.equal(hf.otp, "111222");
    assert.equal(muse.found, true);
    assert.equal(muse.otp, "654321");
    assert.equal(hfAgain.otp, "111222");
    assert.equal(fake.getConnections(), 1, "pooled connection shared safely between providers");
    assert.ok(fake.commands.includes('UID SEARCH FROM "higgsfield" TEXT "reader@icloud.com"'));
    assert.ok(fake.commands.includes('UID SEARCH FROM "muse" TEXT "reader@icloud.com"'));
    assert.ok(fake.commands.includes('UID SEARCH FROM "meta" TEXT "reader@icloud.com"'));
  } finally {
    pool.close();
    await fake.close();
    config.setEnvFilePath(null);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
