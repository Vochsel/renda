import { decompress as zstdDecompress } from "fzstd";

/**
 * Low-level .blend reader. A .blend is a dump of Blender's in-memory structs: a header, a list of blocks (each
 * tagged with the memory address it had), and one block ("DNA1") describing the layout of every struct as this
 * Blender version compiled it. Reading fields by name through that description is what makes one reader work
 * across versions. Nothing here knows about scenes; see scene.ts.
 */

type Field = { type: string; offset: number; pointer: boolean; count: number };
type StructDef = { name: string; size: number; fields: Map<string, Field> };
export type Block = { code: string; address: bigint; offset: number; length: number; sdna: number; count: number; owner: number };

export class BlendError extends Error {}

const ZSTD_MAGIC = 0xfd2fb528;
const LE = true;
const utf8 = new TextDecoder();

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Undo Blender's optional whole-file compression (gzip before 3.0, seekable zstd since). */
export async function decompressBlend(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length < 12) throw new BlendError("The file is too short to be a .blend.");
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return gunzip(bytes);
  const magic = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, LE);
  return magic === ZSTD_MAGIC ? zstdDecompress(bytes) : bytes;
}

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

export class BlendFile {
  readonly version: number;
  readonly blocks: Block[] = [];
  private readonly view: DataView;
  private readonly pointerSize: 4 | 8;
  /**
   * Addresses are only unique within one datablock and the DATA blocks that follow it (Blender reuses temporary
   * memory while saving), so each datablock has its own map. Pointers to other datablocks go through `shared`.
   */
  private readonly owned: Map<bigint, Block>[] = [];
  private readonly shared = new Map<bigint, Block>();
  private structs: StructDef[] = [];
  private readonly structByName = new Map<string, StructDef>();
  private typeSizes = new Map<string, number>();

  static async open(bytes: Uint8Array): Promise<BlendFile> {
    return new BlendFile(await decompressBlend(bytes));
  }

  constructor(readonly bytes: Uint8Array) {
    if (ascii(bytes, 0, 7) !== "BLENDER") throw new BlendError("This isn't a .blend file.");
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Up to 4.x: "BLENDER-v405" (pointer size, endianness, version). Since 5.0: "BLENDER17-01v0500", 64-bit little endian.
    const modern = /^BLENDER(\d\d)-(\d\d)v(\d{4})$/.exec(ascii(bytes, 0, 17));
    let pos: number;
    if (modern) {
      if (modern[2] !== "01") throw new BlendError(`This .blend uses file format ${modern[2]}, which is newer than this reader.`);
      pos = Number(modern[1]);
      this.pointerSize = 8;
      this.version = Number(modern[3]);
    } else {
      if (ascii(bytes, 8, 9) !== "v") throw new BlendError("Big-endian .blend files aren't supported.");
      pos = 12;
      this.pointerSize = ascii(bytes, 7, 8) === "_" ? 4 : 8;
      this.version = Number(ascii(bytes, 9, 12));
    }
    let dna: Block | undefined;
    for (;;) {
      const b = this.readBlockHeader(pos, Boolean(modern));
      if (b.code === "ENDB") break;
      if (b.offset + b.length > bytes.length) throw new BlendError("The .blend is truncated.");
      pos = b.offset + b.length;
      if (b.code === "DNA1") dna = b;
      else {
        if (b.code !== "DATA" || !this.owned.length) this.owned.push(new Map());
        b.owner = this.owned.length - 1;
        this.owned[b.owner].set(b.address, b);
        if (b.code !== "DATA") this.shared.set(b.address, b);
        this.blocks.push(b);
      }
    }
    if (!dna) throw new BlendError("The .blend has no struct description (DNA1).");
    this.readDna(dna);
  }

  private readBlockHeader(pos: number, large: boolean): Block {
    const v = this.view;
    if (pos + 8 > v.byteLength) throw new BlendError("The .blend is truncated.");
    const code = ascii(this.bytes, pos, pos + 4).replace(/\0+$/, "");
    if (code === "ENDB") return { code, address: 0n, offset: pos, length: 0, sdna: 0, count: 0, owner: 0 };
    if (large) {
      return {
        code, sdna: v.getInt32(pos + 4, LE), address: v.getBigUint64(pos + 8, LE),
        length: Number(v.getBigInt64(pos + 16, LE)), count: Number(v.getBigInt64(pos + 24, LE)), offset: pos + 32, owner: 0,
      };
    }
    const p = this.pointerSize;
    return {
      code, length: v.getInt32(pos + 4, LE), address: this.address(pos + 8),
      sdna: v.getInt32(pos + 8 + p, LE), count: v.getInt32(pos + 12 + p, LE), offset: pos + 16 + p, owner: 0,
    };
  }

  private readDna(block: Block) {
    const v = this.view;
    let pos = block.offset + 4; // "SDNA"
    const align = () => { pos += (4 - ((pos - block.offset) % 4)) % 4; };
    const strings = () => {
      pos += 4; // "NAME" / "TYPE"
      const n = v.getInt32(pos, LE);
      pos += 4;
      const out: string[] = [];
      for (let i = 0; i < n; i++) {
        const end = this.bytes.indexOf(0, pos);
        out.push(ascii(this.bytes, pos, end));
        pos = end + 1;
      }
      align();
      return out;
    };
    const names = strings();
    const types = strings();
    pos += 4; // "TLEN"
    const sizes = types.map((_, i) => v.getUint16(pos + i * 2, LE));
    pos += types.length * 2;
    align();
    pos += 4; // "STRC"
    const n = v.getInt32(pos, LE);
    pos += 4;
    this.typeSizes = new Map(types.map((t, i) => [t, sizes[i]]));
    for (let i = 0; i < n; i++) {
      const type = v.getUint16(pos, LE);
      const nFields = v.getUint16(pos + 2, LE);
      pos += 4;
      const fields = new Map<string, Field>();
      let offset = 0;
      for (let f = 0; f < nFields; f++, pos += 4) {
        const ft = v.getUint16(pos, LE);
        const raw = names[v.getUint16(pos + 2, LE)];
        const pointer = raw.startsWith("*") || raw.startsWith("(");
        const count = [...raw.matchAll(/\[(\d+)\]/g)].reduce((a, m) => a * Number(m[1]), 1);
        fields.set(raw.replace(/^[(*]+/, "").replace(/[)[].*$/, ""), { type: types[ft], offset, pointer, count });
        offset += (pointer ? this.pointerSize : sizes[ft]) * count;
      }
      const def = { name: types[type], size: sizes[type], fields };
      this.structs.push(def);
      this.structByName.set(def.name, def);
    }
  }

  private address(pos: number): bigint {
    return this.pointerSize === 8 ? this.view.getBigUint64(pos, LE) : BigInt(this.view.getUint32(pos, LE));
  }

  /** The block a pointer stored in `from` leads to. */
  blockAt(address: bigint, from: Block): Block | null {
    if (address === 0n) return null;
    return this.owned[from.owner].get(address) ?? this.shared.get(address) ?? null;
  }

  /** The block's first struct, using the layout the block was written with. */
  node(block: Block, index = 0): Node {
    const def = this.structs[block.sdna];
    return new Node(this, def, block.offset + index * def.size, block);
  }

  /** Every datablock with this two-letter code (OB, ME, MA, …). */
  datablocks(code: string): Node[] {
    return this.blocks.filter((b) => b.code === code).map((b) => this.node(b));
  }

  /** Aligned copy of a block's bytes, for typed-array views. */
  data(block: Block): ArrayBuffer {
    return this.bytes.slice(block.offset, block.offset + block.length).buffer as ArrayBuffer;
  }

  /** @internal Field access for {@link Node}. */
  read = {
    pointer: (pos: number) => this.address(pos),
    pointerSize: () => this.pointerSize,
    struct: (name: string) => this.structByName.get(name),
    size: (type: string) => this.typeSizes.get(type) ?? 0,
    number: (type: string, pos: number): number => {
      const v = this.view;
      switch (type) {
        case "float": return v.getFloat32(pos, LE);
        case "double": return v.getFloat64(pos, LE);
        case "int": return v.getInt32(pos, LE);
        case "short": return v.getInt16(pos, LE);
        case "ushort": return v.getUint16(pos, LE);
        case "char": case "int8_t": return v.getInt8(pos);
        case "uchar": case "uint8_t": case "bool": return v.getUint8(pos);
        case "int64_t": return Number(v.getBigInt64(pos, LE));
        case "uint64_t": return Number(v.getBigUint64(pos, LE));
        default: return v.getUint32(pos, LE); // uint32_t and friends
      }
    },
    string: (pos: number, max: number) => {
      const end = this.bytes.indexOf(0, pos);
      return utf8.decode(this.bytes.subarray(pos, end < 0 || end > pos + max ? pos + max : end));
    },
  };
}

/** One struct in the file. Field lookups take several names because Blender renames fields between versions. */
export class Node {
  constructor(readonly file: BlendFile, private readonly def: StructDef, private readonly pos: number, readonly block: Block) {}

  get type(): string {
    return this.def.name;
  }

  private field(names: string[]): Field | undefined {
    for (const n of names) {
      const f = this.def.fields.get(n);
      if (f) return f;
    }
    return undefined;
  }

  has(...names: string[]): boolean {
    return this.field(names) !== undefined;
  }

  /** A number, or 0 when this version has no such field. */
  num(...names: string[]): number {
    const f = this.field(names);
    return f && !f.pointer ? this.file.read.number(f.type, this.pos + f.offset) : 0;
  }

  nums(...names: string[]): number[] {
    const f = this.field(names);
    if (!f || f.pointer) return [];
    const size = this.file.read.size(f.type);
    return Array.from({ length: f.count }, (_, i) => this.file.read.number(f.type, this.pos + f.offset + i * size));
  }

  /** A char[] field, or the string a char* points at. */
  str(...names: string[]): string {
    const f = this.field(names);
    if (!f) return "";
    if (!f.pointer) return this.file.read.string(this.pos + f.offset, f.count);
    const b = this.target(...names);
    return b ? this.file.read.string(b.offset, b.length) : "";
  }

  /** An embedded struct. */
  sub(...names: string[]): Node | null {
    const f = this.field(names);
    const def = f && !f.pointer ? this.file.read.struct(f.type) : undefined;
    return f && def ? new Node(this.file, def, this.pos + f.offset, this.block) : null;
  }

  /** The block a pointer field points at. */
  target(...names: string[]): Block | null {
    const f = this.field(names);
    return f?.pointer ? this.file.blockAt(this.file.read.pointer(this.pos + f.offset), this.block) : null;
  }

  ptr(...names: string[]): Node | null {
    const b = this.target(...names);
    return b && this.file.node(b);
  }

  /** The structs an array pointer points at. */
  array(...names: string[]): Node[] {
    const b = this.target(...names);
    return b ? Array.from({ length: b.count }, (_, i) => this.file.node(b, i)) : [];
  }

  /** The targets of a pointer-to-pointers field (such as `**mat`). */
  pointers(...names: string[]): (Node | null)[] {
    const b = this.target(...names);
    if (!b) return [];
    const size = this.file.read.pointerSize();
    return Array.from({ length: Math.floor(b.length / size) }, (_, i) => {
      const t = this.file.blockAt(this.file.read.pointer(b.offset + i * size), b);
      return t && this.file.node(t);
    });
  }

  /** Walk a ListBase field. */
  *list(...names: string[]): Generator<Node> {
    const seen = new Set<bigint>();
    for (let n = this.sub(...names)?.ptr("first") ?? null; n && !seen.has(n.block.address); n = n.ptr("next")) {
      seen.add(n.block.address);
      yield n;
    }
  }

  /** Datablock name without its two-letter type prefix. */
  get name(): string {
    return this.sub("id")?.str("name").slice(2) ?? "";
  }
}
