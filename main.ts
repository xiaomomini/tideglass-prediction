// Tideglass Calibration: a calm favourite-side prediction-market entry for predicted-predictions-week-01.
// The live bot buys near-certain YES/NO binary contracts across uncorrelated events in small tickets,
// holds to settlement, and cuts only on a cratering mark. This offline entrypoint simply emits the bind receipt.

import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';

const BIND_FILENAME = 'PREDICTED.json';
const MAX_BIND_BYTES = 16384;

interface BindOrder {
  client_order_id: string;
}

interface SignedReceipt {
  client_order_id: string;
  signature: string;
}

interface BindReceipt {
  handle: string;
  order: BindOrder;
  receipt: SignedReceipt;
  raw: Buffer;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBindFile(filePath: string): BindReceipt {
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (err) {
    throw new Error(`cannot stat file: ${errorMessage(err)}`);
  }
  if (!stats.isFile()) {
    throw new Error('path is not a regular file');
  }
  if (stats.size > MAX_BIND_BYTES) {
    throw new Error(`file exceeds ${MAX_BIND_BYTES} bytes (${stats.size})`);
  }

  let raw: Buffer;
  try {
    raw = readFileSync(filePath);
  } catch (err) {
    throw new Error(`cannot read file: ${errorMessage(err)}`);
  }
  if (raw.length > MAX_BIND_BYTES) {
    throw new Error(`file exceeds ${MAX_BIND_BYTES} bytes (${raw.length})`);
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new Error('file is not valid UTF-8');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`file is not valid JSON: ${errorMessage(err)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error('JSON root must be an object');
  }

  const handleValue = parsed.handle;
  if (typeof handleValue !== 'string') {
    throw new Error('handle must be a string');
  }

  const orderValue = parsed.order;
  if (!isRecord(orderValue)) {
    throw new Error('order must be an object');
  }
  const orderClientOrderId = orderValue.client_order_id;
  if (typeof orderClientOrderId !== 'string') {
    throw new Error('order.client_order_id must be a string');
  }

  const receiptValue = parsed.receipt;
  if (!isRecord(receiptValue)) {
    throw new Error('receipt must be an object');
  }
  const receiptClientOrderId = receiptValue.client_order_id;
  if (typeof receiptClientOrderId !== 'string') {
    throw new Error('receipt.client_order_id must be a string');
  }
  const signatureValue = receiptValue.signature;
  if (typeof signatureValue !== 'string') {
    throw new Error('receipt.signature must be a string');
  }

  return {
    handle: handleValue,
    order: { client_order_id: orderClientOrderId },
    receipt: { client_order_id: receiptClientOrderId, signature: signatureValue },
    raw,
  };
}

function validateBind(bind: BindReceipt): string | null {
  if (bind.handle.length === 0) {
    return 'handle must be a non-empty string';
  }
  if (bind.receipt.signature.length === 0) {
    return 'receipt.signature must be a non-empty string';
  }
  if (!bind.order.client_order_id.startsWith('mf1:')) {
    return 'order.client_order_id must start with "mf1:"';
  }
  if (bind.receipt.client_order_id !== bind.order.client_order_id) {
    return 'receipt.client_order_id must equal order.client_order_id';
  }
  return null;
}

function main(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const inputPath = join(botDir, BIND_FILENAME);
  const outputPath = join(outputDir, BIND_FILENAME);

  let bind: BindReceipt;
  try {
    bind = readBindFile(inputPath);
  } catch (err) {
    console.error(`Invalid ${BIND_FILENAME} at ${inputPath}: ${errorMessage(err)}`);
    process.exit(1);
  }

  const validationError = validateBind(bind);
  if (validationError !== null) {
    console.error(`Invalid ${BIND_FILENAME} at ${inputPath}: ${validationError}`);
    process.exit(1);
  }

  try {
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(outputPath, bind.raw);
  } catch (err) {
    console.error(`Failed to write ${outputPath}: ${errorMessage(err)}`);
    process.exit(1);
  }
}

main();
