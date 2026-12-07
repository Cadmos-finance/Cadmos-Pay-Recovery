import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { english } from "viem/accounts";

import { decryptV2Backup, RECOVERY_V2_PREFIX } from "../scripts/decryptBackup.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(repositoryRoot, "scripts", "decryptBackup.mjs");

const BASE62_DIGITS =
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

function encodeIndexBase62(index) {
  const hi = Math.floor(index / 62);
  const lo = index % 62;
  return `${BASE62_DIGITS[hi]}${BASE62_DIGITS[lo]}`;
}

function encryptV2LikeMobile(mnemonic, encryptionKey, nonce = randomBytes(12)) {
  const words = mnemonic.trim().split(/\s+/);
  const encoded = words
    .map((word) => {
      const idx = english.indexOf(word);
      assert.ok(idx >= 0, `unknown BIP-39 word: ${word}`);
      return encodeIndexBase62(idx);
    })
    .join("");

  const aesKey = createHash("sha256")
    .update(`cadmos.recovery.v2/${encryptionKey}`, "utf8")
    .digest();
  const cipher = createCipheriv("aes-256-gcm", aesKey, nonce);
  const encrypted = Buffer.concat([
    cipher.update(encoded, "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  return `${RECOVERY_V2_PREFIX}${nonce.toString("hex")}.${encrypted.toString("hex")}`;
}

const TEST_MNEMONIC =
  "test test test test test test test test test test test junk";
const EXPECTED_SIGNATORY = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const TEST_ENCRYPTION_KEY = Buffer.alloc(16, 0x11).toString("hex");
const WRONG_TEST_KEY = Buffer.alloc(16, 0x22).toString("hex");

test("decryptV2Backup recovers mnemonic and signatory address from a mobile v2 backup", () => {
  const nonce = Buffer.from("00112233445566778899aabb", "hex");
  const backup = encryptV2LikeMobile(TEST_MNEMONIC, TEST_ENCRYPTION_KEY, nonce);

  const result = decryptV2Backup(backup, TEST_ENCRYPTION_KEY);

  assert.equal(result.mnemonic, TEST_MNEMONIC);
  assert.equal(result.signatoryAddress, EXPECTED_SIGNATORY);
});

test("decryptV2Backup rejects non-v2 backups, wrong keys, and tampered ciphertexts", () => {
  const backup = encryptV2LikeMobile(TEST_MNEMONIC, TEST_ENCRYPTION_KEY);

  assert.throws(
    () => decryptV2Backup("U2FsdGVkX1+legacybackup", TEST_ENCRYPTION_KEY),
    /Only v2\. encrypted backups are supported/,
  );

  assert.throws(
    () => decryptV2Backup(backup, WRONG_TEST_KEY),
    /Failed to decrypt v2 backup/,
  );

  const flippedLastChar = backup.endsWith("0") ? "1" : "0";
  const tampered = `${backup.slice(0, -1)}${flippedLastChar}`;
  assert.throws(
    () => decryptV2Backup(tampered, TEST_ENCRYPTION_KEY),
    /Failed to decrypt v2 backup/,
  );
});

test("decryptV2Backup rejects a decrypted mnemonic with an invalid BIP-39 checksum", () => {
  const invalidChecksumMnemonic =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon";
  const backup = encryptV2LikeMobile(invalidChecksumMnemonic, TEST_ENCRYPTION_KEY);

  assert.throws(
    () => decryptV2Backup(backup, TEST_ENCRYPTION_KEY),
    /BIP-39 checksum/,
  );
});

test("CLI reads backup and key from stdin and refuses secrets on argv", async () => {
  const backup = encryptV2LikeMobile(TEST_MNEMONIC, TEST_ENCRYPTION_KEY);

  const okRun = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [scriptPath], (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`CLI failed: ${stderr || error.message}`));
        return;
      }
      resolve({ stdout, stderr });
    });
    child.stdin.end(`${backup}\n${TEST_ENCRYPTION_KEY}\n`);
  });

  assert.match(okRun.stdout, new RegExp(`Signatory address: ${EXPECTED_SIGNATORY}`));
  assert.match(okRun.stdout, new RegExp(`Seed phrase: ${TEST_MNEMONIC}`));

  const argRun = await new Promise((resolve) => {
    execFile(process.execPath, [scriptPath, backup, TEST_ENCRYPTION_KEY], (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });

  assert.notEqual(argRun.code, 0);
  assert.match(argRun.stderr, /Do not pass secrets as CLI arguments/);
});
