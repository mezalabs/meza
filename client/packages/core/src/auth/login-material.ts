import { aesGcmDecrypt, aesGcmEncrypt } from '../crypto/keys.ts';
import { deserializeIdentity } from '../crypto/primitives.ts';
import type { LoginMaterial } from './boundary-storage.ts';

function pack(iv: Uint8Array, data: Uint8Array) {
  const packed = new Uint8Array(iv.length + data.length);
  packed.set(iv);
  packed.set(data, iv.length);
  return packed;
}
/** Validate and stage encrypted setup without touching the current login's storage. */
export async function prepareLoginMaterial(
  master: Uint8Array,
  iv: Uint8Array,
  encrypted: Uint8Array,
): Promise<LoginMaterial> {
  return prepareMaterial(
    master,
    iv,
    encrypted,
    crypto.getRandomValues(new Uint8Array(32)),
  );
}
/** Reuse a wrapping key only within the same login, never across replacement. */
export async function prepareMaterial(
  master: Uint8Array,
  iv: Uint8Array,
  encrypted: Uint8Array,
  wrapping: Uint8Array,
): Promise<LoginMaterial> {
  const plain = await aesGcmDecrypt(master, encrypted, iv);
  try {
    deserializeIdentity(plain);
  } finally {
    plain.fill(0);
  }
  const wrapped = await aesGcmEncrypt(wrapping, master);
  return {
    bundle: pack(iv, encrypted),
    wrapped: btoa(String.fromCharCode(...pack(wrapped.iv, wrapped.ciphertext))),
    wrapping: btoa(String.fromCharCode(...wrapping)),
  };
}
