import { DataStream } from './datastream';

/**
 * SignonExchangeAttributeReq
 *
 * First message the CLIENT sends to the server after the TCP connection.
 * It carries the client seed and declares version and datastream level.
 *
 * Corresponds to SignonExchangeAttributeReq.java in JT400.
 *
 * Layout (52 bytes with seed, 38 without):
 *
 *   [header 20 byte]
 *   [CP 0x1101 — client version  — LL=10, data=1         ]
 *   [CP 0x1102 — datastream level — LL=8,  data=8         ]
 *   [CP 0x1103 — client seed     — LL=14, data=8 bytes    ] ← only if seed != null
 */
export class SignonExchangeAttributeReq extends DataStream {

  constructor(seed: Buffer | null) {
    super(Buffer.alloc(seed !== null ? 52 : 38));

    this.setLength(this.data.length);
    this.setServerID(0xE009);
    this.setReqRepID(0x7003);

    // CP 0x1101 — client version
    // LL=10: 4(LL) + 2(CP) + 4(data)
    this.set32bit(10,     20);  // LL
    this.set16bit(0x1101, 24);  // CP
    this.set32bit(1,      26);  // version = 1

    // CP 0x1102 — datastream level
    // LL=8: 4(LL) + 2(CP) + 2(data)
    this.set32bit(8,      30);  // LL
    this.set16bit(0x1102, 34);  // CP
    this.set16bit(8,      36);  // level = 8 (supports password level 4)

    // CP 0x1103 — client seed (optional)
    // LL=14: 4(LL) + 2(CP) + 8(seed)
    if (seed !== null) {
      this.set32bit(14,     38);  // LL
      this.set16bit(0x1103, 42);  // CP
      seed.copy(this.data,  44);  // 8-byte seed
    }
  }
}

/**
 * SignonExchangeAttributeRep
 *
 * Server reply to SignonExchangeAttributeReq.
 * Contains OS version, server level, password level and server seed.
 *
 * Corresponds to SignonExchangeAttributeRep.java in JT400.
 *
 * Fixed fields:
 *   offset 20 (4 bytes) — return code
 *   offset 30 (4 bytes) — server version (VRM)
 *   offset 40 (2 bytes) — server level
 *
 * Variable parameters (looked up with findCP from offset 42):
 *   CP 0x1103 — server seed (8 bytes)
 *   CP 0x1119 — password level (1 byte)
 *   CP 0x111F — job name bytes
 */
export class SignonExchangeAttributeRep extends DataStream {

  constructor(data: Buffer) {
    super(data);
  }

  getRC(): number {
    return this.get32bit(20);
  }

  getServerVersion(): number {
    return this.get32bit(30);
  }

  getServerLevel(): number {
    return this.get16bit(40);
  }

  getServerSeed(): Buffer | null {
    const offset = this.findCP(0x1103, 42);
    if (offset === -1) return null;
    return this.data.slice(offset + 6, offset + 14);
  }

  getPasswordLevel(): number {
    const offset = this.findCP(0x1119, 42);
    if (offset === -1) return 0;
    return this.get8bit(offset + 6);
  }

  getJobNameBytes(): Buffer {
    const offset = this.findCP(0x111F, 42);
    if (offset === -1) return Buffer.alloc(0);
    const ll = this.get32bit(offset);
    // the first 4 bytes after the CP are reserved, the job name starts at +10
    return this.data.slice(offset + 10, offset + ll);
  }
}