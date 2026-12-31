import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

export const USER_PRESENT = 0x01;
export const USER_VERIFIED = 0x04;

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();
const b64 = (data: Buffer | string) => Buffer.from(data).toString("base64url");

/** Signs WebAuthn answers like a real device. Pass overrides to produce answers
 * a server must refuse. */
export class TestAuthenticator {
  id = randomBytes(32);
  count = 0;
  origin = "http://control.localhost";
  rpId = "control.localhost";
  flags = USER_PRESENT | USER_VERIFIED;
  privateKey: KeyObject;
  private cose: Buffer;

  constructor() {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const { x, y } = publicKey.export({ format: "jwk" });
    this.privateKey = privateKey;
    this.cose = Buffer.concat([
      Buffer.from([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 0x20]),
      Buffer.from(x!, "base64url"),
      Buffer.from([0x22, 0x58, 0x20]),
      Buffer.from(y!, "base64url"),
    ]);
  }

  with(overrides: Partial<TestAuthenticator>): TestAuthenticator {
    return Object.assign(Object.create(TestAuthenticator.prototype) as TestAuthenticator, this, overrides);
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
  }

  private authData(extraFlags = 0): Buffer {
    const tail = Buffer.alloc(5);
    tail[0] = this.flags | extraFlags;
    tail.writeUInt32BE(++this.count, 1);
    return Buffer.concat([sha256(this.rpId), tail]);
  }

  private answer(response: Record<string, string>): string {
    return JSON.stringify({ id: b64(this.id), rawId: b64(this.id), type: "public-key", response, clientExtensionResults: {} });
  }

  create(challenge: string): string {
    const auth = Buffer.concat([this.authData(0x40), Buffer.alloc(16), Buffer.from([0, this.id.length]), this.id, this.cose]);
    const attestation = Buffer.concat([
      Buffer.from("\xa3\x63fmt\x64none\x67attStmt\xa0\x68authData\x58", "latin1"),
      Buffer.from([auth.length]),
      auth,
    ]);
    return this.answer({
      clientDataJSON: b64(this.clientData("webauthn.create", challenge)),
      attestationObject: b64(attestation),
    });
  }

  get(challenge: string): string {
    const client = this.clientData("webauthn.get", challenge);
    const auth = this.authData();
    return this.answer({
      clientDataJSON: b64(client),
      authenticatorData: b64(auth),
      signature: b64(sign("sha256", Buffer.concat([auth, sha256(client)]), this.privateKey)),
      userHandle: b64("waymark-owner"),
    });
  }
}
