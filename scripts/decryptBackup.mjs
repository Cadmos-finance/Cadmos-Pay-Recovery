import { createDecipheriv, createHash } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { english, mnemonicToAccount } from "viem/accounts";

export const RECOVERY_V2_PREFIX = "v2.";

const BASE62_DIGITS =
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const HEX_RE = /^[0-9a-f]+$/i;
const VALID_WORD_COUNTS = new Set([12, 15, 18, 21, 24]);
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;

function deriveV2AesKey(encryptionKey) {
  return createHash("sha256")
    .update(`cadmos.recovery.v2/${encryptionKey}`, "utf8")
    .digest();
}

function decodeBase62Indices(encoded) {
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length % 2 !== 0) {
    throw new Error("Decrypted backup payload has an invalid length.");
  }

  const wordCount = encoded.length / 2;
  if (!VALID_WORD_COUNTS.has(wordCount)) {
    throw new Error(`Unexpected mnemonic length (${wordCount} words).`);
  }

  const indices = [];
  for (let i = 0; i < encoded.length; i += 2) {
    const hi = BASE62_DIGITS.indexOf(encoded[i]);
    const lo = BASE62_DIGITS.indexOf(encoded[i + 1]);
    if (hi < 0 || lo < 0) {
      throw new Error("Decrypted backup payload contains non-base62 characters.");
    }
    const index = hi * 62 + lo;
    if (index >= english.length) {
      throw new Error(`Word index out of BIP-39 range: ${index}.`);
    }
    indices.push(index);
  }

  return indices;
}

function verifyBip39Checksum(indices) {
  const wordCount = indices.length;
  const checksumBits = wordCount / 3;
  const entropyBytesLen = (wordCount * 11 - checksumBits) / 8;

  let bits = 0n;
  for (const index of indices) {
    bits = (bits << 11n) | BigInt(index);
  }

  const mask = (1n << BigInt(checksumBits)) - 1n;
  const actualChecksum = Number(bits & mask);
  let entropyInt = bits >> BigInt(checksumBits);

  const entropy = Buffer.alloc(entropyBytesLen);
  for (let i = entropyBytesLen - 1; i >= 0; i -= 1) {
    entropy[i] = Number(entropyInt & 0xffn);
    entropyInt >>= 8n;
  }

  const expectedChecksum =
    createHash("sha256").update(entropy).digest()[0] >> (8 - checksumBits);

  if (actualChecksum !== expectedChecksum) {
    throw new Error("Decrypted mnemonic failed BIP-39 checksum verification.");
  }
}

export function decryptV2Backup(encryptedBackup, encryptionKey) {
  const backup = typeof encryptedBackup === "string" ? encryptedBackup.trim() : "";
  const key = typeof encryptionKey === "string" ? encryptionKey.trim() : "";

  if (!backup) {
    throw new Error("Encrypted backup is required.");
  }
  if (!key) {
    throw new Error("Encryption key is required.");
  }
  if (!backup.startsWith(RECOVERY_V2_PREFIX)) {
    throw new Error("Unsupported backup format. Only v2. encrypted backups are supported.");
  }

  const parts = backup.slice(RECOVERY_V2_PREFIX.length).split(".");
  if (parts.length !== 2) {
    throw new Error("Malformed v2 backup. Expected v2.<nonceHex>.<cipherHex>.");
  }

  const [nonceHex, cipherHex] = parts;
  if (!HEX_RE.test(nonceHex) || nonceHex.length !== NONCE_BYTES * 2) {
    throw new Error("Malformed v2 backup nonce.");
  }
  if (!HEX_RE.test(cipherHex) || cipherHex.length % 2 !== 0) {
    throw new Error("Malformed v2 backup ciphertext.");
  }

  const nonce = Buffer.from(nonceHex, "hex");
  const encrypted = Buffer.from(cipherHex, "hex");
  if (encrypted.length <= AUTH_TAG_BYTES) {
    throw new Error("Malformed v2 backup ciphertext length.");
  }

  const ciphertext = encrypted.subarray(0, -AUTH_TAG_BYTES);
  const authTag = encrypted.subarray(-AUTH_TAG_BYTES);

  let plaintext;
  try {
    const decipher = createDecipheriv("aes-256-gcm", deriveV2AesKey(key), nonce);
    decipher.setAuthTag(authTag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Failed to decrypt v2 backup. Check both the backup string and encryption key.");
  }

  const indices = decodeBase62Indices(plaintext);
  verifyBip39Checksum(indices);

  const mnemonic = indices.map((index) => english[index]).join(" ");
  const { address: signatoryAddress } = mnemonicToAccount(mnemonic);

  return { mnemonic, signatoryAddress };
}

function printUsage() {
  process.stderr.write(
    [
      "Usage: npm run decrypt-backup",
      "",
      "Offline decryptor for Cadmos v2. encrypted recovery backups (AES-256-GCM).",
      "Reads the v2. backup and encryption key from stdin/terminal so secrets are",
      "never passed in command-line arguments or shell history.",
      "",
      "When piping non-interactively, provide 2 lines on stdin:",
      "  line 1: v2.<nonceHex>.<cipherHex>",
      "  line 2: <encryptionKey>",
      "",
    ].join("\n"),
  );
}

async function readInputsFromStdin() {
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const backup = await rl.question("Encrypted recovery backup (v2....): ");
      const key = await rl.question("Encryption key: ");
      return { backup, key };
    } finally {
      rl.close();
    }
  }

  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const lines = Buffer.concat(chunks)
    .toString("utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    throw new Error(
      "Expected 2 non-empty lines on stdin: line 1 = v2 backup, line 2 = encryption key.",
    );
  }
  return { backup: lines[0], key: lines[1] };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printUsage();
    return;
  }
  if (args.length > 0) {
    throw new Error(
      "Do not pass secrets as CLI arguments. Run `npm run decrypt-backup` and enter them when prompted.",
    );
  }

  const { backup, key } = await readInputsFromStdin();
  const { mnemonic, signatoryAddress } = decryptV2Backup(backup, key);

  process.stdout.write(
    `Signatory address: ${signatoryAddress}\nSeed phrase: ${mnemonic}\n`,
  );
}

const isEntrypoint =
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((error) => {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exitCode = 1;
  });
}
