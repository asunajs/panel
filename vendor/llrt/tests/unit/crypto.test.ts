import defaultImport from "node:crypto";
import legacyImport from "crypto";

it("node:crypto should be the same as crypto", () => {
  expect(defaultImport).toStrictEqual(legacyImport);
});

const {
  createHash,
  createHmac,
  createCipheriv,
  createDecipheriv,
  publicEncrypt,
  privateDecrypt,
  pbkdf2Sync,
  randomBytes,
  randomInt,
  randomUUID,
  randomFillSync,
  randomFill,
  getRandomValues,
  webcrypto,
} = defaultImport;

describe("crypto object/module", () => {
  it("should have a createHash()", () => {
    expect(crypto.createHash).toBeDefined();
    expect(createHash).toBeDefined();
  });
  it("should have a createHmac()", () => {
    expect(globalThis.crypto.createHmac).toBeDefined();
    expect(createHmac).toBeDefined();
  });
  it("should have a randomBytes()", () => {
    expect(globalThis.crypto.randomBytes).toBeDefined();
    expect(randomBytes).toBeDefined();
  });
  it("should have a randomInt()", () => {
    expect(globalThis.crypto.randomInt).toBeDefined();
    expect(randomInt).toBeDefined();
  });
  it("should have a randomUUID()", () => {
    expect(globalThis.crypto.randomUUID).toBeDefined();
    expect(randomUUID).toBeDefined();
  });
  it("should have a randomFillSync()", () => {
    expect(globalThis.crypto.randomFillSync).toBeDefined();
    expect(randomFillSync).toBeDefined();
  });
  it("should have a randomFill()", () => {
    expect(globalThis.crypto.randomFill).toBeDefined();
    expect(randomFill).toBeDefined();
  });
  it("should have a webcrypto and should be equal to globalThis.crypto", () => {
    expect(webcrypto).toBeDefined();
    expect(webcrypto === globalThis.crypto).toBeTruthy();
    expect(webcrypto).toStrictEqual(globalThis.crypto);
  });
});

describe("Hashing", () => {
  it("should hash to sha256 with b64 encoding", () => {
    let hash = createHash("sha256").update("message").digest("base64");
    expect(hash).toEqual("q1MKE+RZFJgrefm34/uplM/R8/si9xzqGvvwK0YMbR0=");
  });

  it("should hash to sha256 with hex encoding", () => {
    let hash = createHash("sha256").update("message").digest("hex");
    expect(hash).toEqual(
      "ab530a13e45914982b79f9b7e3fba994cfd1f3fb22f71cea1afbf02b460c6d1d"
    );
  });

  it("should hash to hmac-sha256 with b64 encoding", () => {
    let hash = createHmac("sha256", "key").update("message").digest("base64");
    expect(hash).toEqual("bp7ym3X//Ft6uuUn1Y/a2y/kLnIZARl2kXNDBl9Y7Uo=");
  });

  it("should hash to hmac-sha256 with hex encoding", () => {
    let hash = createHmac("sha256", "key").update("message").digest("hex");
    expect(hash).toEqual(
      "6e9ef29b75fffc5b7abae527d58fdadb2fe42e7219011976917343065f58ed4a"
    );
  });
  it("should hash to hmac-md5", () => {
    const hash = createHmac("md5", "key").update("message").digest("hex");
    expect(hash).toEqual("4e4748e62b463521f6775fbf921234b5");
  });
});

describe("symmetric ciphers", () => {
  const vectors = [
    ["aes-128-cbc", 16, "1c90dd4078388a2f2cdee31205b1f222"],
    ["aes-192-cbc", 24, "7125d62daf039a53cb3c12b8f138837c"],
    ["aes-256-cbc", 32, "f563737a376afbed282274255a7fcabd"],
    ["aes-128-ecb", 16, "5c77a4f1c277a7629f98220cd0fa26d9"],
    ["aes-192-ecb", 24, "a101f4b86915e04cbd977551e3be9d06"],
    ["aes-256-ecb", 32, "8238edc08278b8f99480d94112e7be94"],
    ["des-ede3-cbc", 24, "4dfc79f8e17fbfdce7ea20f23fba2be6"],
  ] as const;

  for (const [algorithm, keyLength, expected] of vectors) {
    it(`should match Node for ${algorithm}`, () => {
      const ecb = algorithm.includes("ecb");
      const key = Buffer.alloc(keyLength, 1);
      const iv = ecb ? null : Buffer.alloc(algorithm.startsWith("des") ? 8 : 16, 2);
      const cipher = createCipheriv(algorithm, key, iv);
      const encrypted = Buffer.concat([
        cipher.update("hello"),
        cipher.update(Buffer.from(" world")),
        cipher.final(),
      ]).toString("hex");
      expect(encrypted).toEqual(expected);

      const decipher = createDecipheriv(algorithm, key, iv);
      const decrypted = Buffer.concat([
        decipher.update(encrypted, "hex"),
        decipher.final(),
      ]).toString();
      expect(decrypted).toEqual("hello world");
    });
  }

  it("should support disabling PKCS#7 padding", () => {
    const key = Buffer.alloc(16, 1);
    const iv = Buffer.alloc(16, 2);
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([
      cipher.update("1234567890123456"),
      cipher.final(),
    ]).toString("hex");
    expect(encrypted).toEqual("5a097394afcc265fcf88b0bb306b0d86");

    const decipher = createDecipheriv("aes-128-cbc", key, iv);
    decipher.setAutoPadding(false);
    const decrypted = Buffer.concat([
      decipher.update(encrypted, "hex"),
      decipher.final(),
    ]).toString();
    expect(decrypted).toEqual("1234567890123456");
  });

  it("should reject invalid padding and key lengths", () => {
    expect(() => createCipheriv("aes-128-cbc", Buffer.alloc(15), Buffer.alloc(16))).toThrow();
    expect(() => createCipheriv("aes-128-cbc", Buffer.alloc(16), Buffer.alloc(15))).toThrow();
    const decipher = createDecipheriv("aes-128-cbc", Buffer.alloc(16), Buffer.alloc(16));
    expect(() => Buffer.concat([decipher.update(Buffer.alloc(16)), decipher.final()])).toThrow();
  });
});

describe("PBKDF2", () => {
  const vectors = [
    ["md5", "042407b552be345ad6eee2cf2f7ed01dd9662d8f0c6950eaec7124aa0c82279e"],
    ["sha1", "ea6c014dc72d6f8ccd1ed92ace1d41f0d8de8957cae93136266537a8d7bf4b76"],
    ["sha256", "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"],
    ["sha512", "e1d9c16aa681708a45f5c7c4e215ceb66e011a2e9f0040713f18aefdb866d53c"],
  ] as const;

  for (const [digest, expected] of vectors) {
    it(`should match Node for ${digest}`, () => {
      expect(pbkdf2Sync("password", "salt", 2, 32, digest).toString("hex")).toEqual(expected);
    });
  }

  it("should reject zero iterations and key length", () => {
    expect(() => pbkdf2Sync("password", "salt", 0, 32, "sha256")).toThrow();
    expect(() => pbkdf2Sync("password", "salt", 2, 0, "sha256")).toThrow();
  });
});

describe("RSA encryption", () => {
  it("should support default OAEP-SHA1, PKCS#1 v1.5 and OAEP-SHA256", async () => {
    const { readFileSync } = await import("node:fs");
    const key = readFileSync("./libs/llrt_test_tls/data/server.key");
    const publicKey = readFileSync("./libs/llrt_test_tls/data/server.pub");
    const toDer = (pem: Buffer) => Buffer.from(pem.toString().replace(/-----[^-]+-----/g, ""), "base64");
    for (const options of [
      { key },
      { key, padding: defaultImport.constants.RSA_PKCS1_PADDING },
      { key, oaepHash: "sha256", oaepLabel: "label" },
    ]) {
      const encrypted = publicEncrypt(options, Buffer.from("secret"));
      const decrypted = privateDecrypt(options, encrypted);
      expect(decrypted.toString()).toEqual("secret");
    }
    const pkcs1 = { padding: defaultImport.constants.RSA_PKCS1_PADDING };
    const encrypted = publicEncrypt({ key: publicKey, ...pkcs1 }, Buffer.from("secret"));
    expect(privateDecrypt({ key, ...pkcs1 }, encrypted).toString()).toEqual("secret");
    const oaep = { oaepHash: "sha256", oaepLabel: "label" };
    const derEncrypted = publicEncrypt({ key: toDer(publicKey), ...oaep }, Buffer.from("secret"));
    expect(privateDecrypt({ key: toDer(key), ...oaep }, derEncrypted).toString()).toEqual("secret");
  });
});

describe("random", () => {
  it("should generate a random buffer synchronously using randomFillSync", () => {
    const buffer = randomFillSync(Buffer.alloc(16));
    expect(buffer.length).toEqual(16);
  });

  it("should generate a random buffer asynchronously using randomFill", (done) => {
    randomFill(Buffer.alloc(16), (err, buffer) => {
      expect(err).toBeNull();
      expect(buffer.length).toEqual(16);
      done();
    });
  });

  it("should generate random bytes synchronously into a Uint8Array using randomFillSync", () => {
    const uint8Array = new Uint8Array(16);
    randomFillSync(uint8Array);
    expect(uint8Array.length).toEqual(16);
    for (const byte of uint8Array) {
      expect(byte >= 0 && byte <= 255).toBeTruthy();
    }
  });

  it("should generate random bytes asynchronously into a DataView using randomFill", (done) => {
    const dataView = new DataView(new ArrayBuffer(32));
    randomFill(dataView, (err, buffer) => {
      expect(err).toBeNull();
      expect(buffer.buffer).toEqual(dataView.buffer);
      expect(dataView.byteLength).toEqual(32);
      for (let i = 0; i < 32; i++) {
        expect(
          dataView.getUint8(i) >= 0 && dataView.getUint8(i) <= 255
        ).toBeTruthy();
      }
      done();
    });
  });

  it("should fill only the requested view range for a typed array with a non-zero byteOffset", () => {
    const backing = new ArrayBuffer(64);
    const view = new Uint8Array(backing, 16, 32);
    view.fill(0);
    randomFillSync(view, 20);
    // Bytes before the fill offset must remain untouched.
    for (let i = 0; i < 20; i++) {
      expect(view[i]).toEqual(0);
    }
    // The rest of the backing buffer (outside the view) must be untouched too.
    const full = new Uint8Array(backing);
    for (let i = 0; i < 16; i++) {
      expect(full[i]).toEqual(0);
    }
  });

  it("should throw a RangeError instead of crashing when offset exceeds the view length", () => {
    const backing = new ArrayBuffer(64);
    const view = new Uint8Array(backing, 16, 32);
    expect(() => {
      randomFillSync(view, 100);
    }).toThrow(RangeError);
  });

  it("should throw a RangeError instead of crashing when size + offset exceeds the view length", () => {
    const backing = new ArrayBuffer(64);
    const view = new Uint8Array(backing, 16, 32);
    expect(() => {
      randomFillSync(view, 0, 100);
    }).toThrow(RangeError);
  });

  it("should generate a random UUID using randomUUID", () => {
    const uuid = randomUUID();
    expect(uuid.length).toEqual(36);
    const uuidRegex =
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    expect(uuid).toMatch(uuidRegex);
  });

  it("should generate a random bytes buffer using randomBytes", () => {
    const buffer = randomBytes(16);
    expect(buffer).toBeInstanceOf(Buffer);
    expect(buffer.length).toEqual(16);
  });

  it("should generate a random int using randomInt", () => {
    // Do it 10 times, to make sure we respect min and max
    for (const number of [...Array(10).keys()]) {
      const randomInteger = randomInt(
        Number.MAX_SAFE_INTEGER - 1,
        Number.MAX_SAFE_INTEGER
      );
      expect(typeof randomInteger).toEqual("number");
      expect(Number.MAX_SAFE_INTEGER - 1).toEqual(randomInteger);
      expect(typeof randomInteger).toEqual("number");
    }

    // Do it 20 times to make sure we never get values outside the range
    for (const number of [...Array(20).keys()]) {
      const randomInteger = randomInt(0, 5);
      expect(randomInteger).toBeLessThan(5);
      expect(randomInteger).toBeGreaterThanOrEqual(0);
    }
  });

  it("should generate random bytes synchronously into a Int8Array using getRandomValues", () => {
    const int8Array = new Int8Array(10);
    getRandomValues(int8Array);
    expect(int8Array.length).toEqual(10);
    for (const byte of int8Array) {
      expect(byte >= -0x80 && byte <= 0x7f).toBeTruthy();
    }
  });

  it("should generate random bytes synchronously into a Uint8Array using getRandomValues", () => {
    const uint8Array = new Uint8Array(10);
    getRandomValues(uint8Array);
    expect(uint8Array.length).toEqual(10);
    for (const byte of uint8Array) {
      expect(byte >= 0x00 && byte <= 0xff).toBeTruthy();
    }
  });

  it("should generate random bytes synchronously into a Uint8ClampedArray using getRandomValues", () => {
    const uint8ClampedArray = new Uint8ClampedArray(10);
    getRandomValues(uint8ClampedArray);
    expect(uint8ClampedArray.length).toEqual(10);
    for (const byte of uint8ClampedArray) {
      expect(byte >= 0x00 && byte <= 0xff).toBeTruthy();
    }
  });

  it("should generate random bytes synchronously into a Int16Array using getRandomValues", () => {
    const int16Array = new Int16Array(10);
    getRandomValues(int16Array);
    expect(int16Array.length).toEqual(10);
    for (const byte of int16Array) {
      expect(byte >= -0x8000 && byte <= 0x7fff).toBeTruthy();
    }
  });

  it("should generate random bytes synchronously into a Uint16Array using getRandomValues", () => {
    const uint16Array = new Uint16Array(10);
    getRandomValues(uint16Array);
    expect(uint16Array.length).toEqual(10);
    for (const byte of uint16Array) {
      expect(byte >= 0x0000 && byte <= 0xffff).toBeTruthy();
    }
  });

  it("should generate random bytes synchronously into a Int32Array using getRandomValues", () => {
    const int32Array = new Int32Array(10);
    getRandomValues(int32Array);
    expect(int32Array.length).toEqual(10);
    for (const byte of int32Array) {
      expect(byte >= -0x80000000 && byte <= 0x7fffffff).toBeTruthy();
    }
  });

  it("should generate random bytes synchronously into a Uint32Array using getRandomValues", () => {
    const uint32Array = new Uint32Array(10);
    getRandomValues(uint32Array);
    expect(uint32Array.length).toEqual(10);
    for (const byte of uint32Array) {
      expect(byte >= 0x00000000 && byte <= 0xffffffff).toBeTruthy();
    }
  });

  it("should be an error, if it exceeds 65536 bytes", () => {
    const int8Array = new BigInt64Array(65536 / 8 + 1);
    let errorMessage = "";
    try {
      getRandomValues(int8Array);
    } catch (ex: any) {
      errorMessage = ex.message;
    }
    expect(errorMessage).toEqual("The requested length exceeds 65,536 bytes");
  });
});

describe("string-hasher shim", () => {
  // Mirrors shims/string-hasher.js
  const stringHasher = async (checksumAlgorithmFn: any, body: any) => {
    const hash = new checksumAlgorithmFn();
    if (body instanceof Blob) {
      hash.update(new Uint8Array(await body.arrayBuffer()));
    } else {
      hash.update(body);
    }
    return hash.digest();
  };

  class SumHasher {
    sum = 0;
    update(data: any) {
      for (let i = 0; i < data.length; i++)
        this.sum = (this.sum + data[i]) & 0xff;
    }
    digest() {
      return this.sum;
    }
  }

  it("hashes a Blob body to the same digest as the raw bytes", async () => {
    const bytes = new TextEncoder().encode("hello world checksum test");
    const expected = await stringHasher(SumHasher, bytes);
    const fromBlob = await stringHasher(SumHasher, new Blob([bytes]));

    expect(fromBlob).toEqual(expected);
    expect(fromBlob).not.toEqual(0); // would be 0 with the old ArrayBuffer bug
  });
});
