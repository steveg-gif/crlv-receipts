import fs from "node:fs/promises";
import path from "node:path";
import sharp, { type Metadata } from "sharp";
import { badRequest } from "../lib/errors.js";
import { newId, sha256 } from "../lib/crypto.js";

export const ALLOWED_FORMATS = { jpeg: "image/jpeg", png: "image/png" } as const;

export interface StoredImage {
  id: string;
  sha256: string;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
  storageKey: string;
  previewKey: string;
}

/** Private image store on local disk (outside any web root). Swap for object storage later. */
export class ImageStore {
  constructor(
    private root: string,
    private maxBytes: number,
  ) {}

  private abs(key: string) {
    const p = path.resolve(this.root, key);
    if (!p.startsWith(path.resolve(this.root) + path.sep)) throw new Error("Invalid storage key");
    return p;
  }

  /** Validate by content (not file name or client MIME), keep original bytes, write an upright preview. */
  async store(companyId: string, buf: Buffer): Promise<StoredImage> {
    if (buf.length === 0) throw badRequest("The file is empty.");
    if (buf.length > this.maxBytes) {
      throw badRequest(`Image is too large (max ${Math.round(this.maxBytes / 1024 / 1024)} MB).`);
    }
    let meta: Metadata;
    try {
      meta = await sharp(buf, { failOn: "error" }).metadata();
    } catch {
      throw badRequest("This file is not a readable image. Use a JPEG or PNG photo.");
    }
    const fmt = meta.format as keyof typeof ALLOWED_FORMATS | undefined;
    if (!fmt || !(fmt in ALLOWED_FORMATS)) {
      throw badRequest(`Unsupported image type (${meta.format ?? "unknown"}). Use JPEG or PNG.`);
    }
    if (!meta.width || !meta.height || meta.width * meta.height > 80_000_000) {
      throw badRequest("Image dimensions are not supported.");
    }
    const id = newId();
    const ext = fmt === "jpeg" ? "jpg" : "png";
    const dir = companyId; // per-company folder; access is still checked in the database
    const storageKey = `${dir}/${id}.${ext}`;
    const previewKey = `${dir}/${id}.preview.jpg`;
    const preview = await sharp(buf)
      .rotate() // apply EXIF orientation so phone photos are upright
      .resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    await fs.mkdir(path.dirname(this.abs(storageKey)), { recursive: true });
    await fs.writeFile(this.abs(storageKey), buf, { flag: "wx", mode: 0o600 });
    await fs.writeFile(this.abs(previewKey), preview, { flag: "wx", mode: 0o600 });
    const oriented = (meta.orientation ?? 1) >= 5;
    return {
      id,
      sha256: sha256(buf),
      mime: ALLOWED_FORMATS[fmt],
      bytes: buf.length,
      width: oriented ? meta.height : meta.width,
      height: oriented ? meta.width : meta.height,
      storageKey,
      previewKey,
    };
  }

  read(key: string): Promise<Buffer> {
    return fs.readFile(this.abs(key));
  }
}
