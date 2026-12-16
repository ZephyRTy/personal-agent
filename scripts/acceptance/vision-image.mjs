import { deflateSync, crc32 } from "node:zlib";
import { randomInt } from "node:crypto";
// Local synthetic OCR challenge. Never use a user's screenshot in live acceptance.
export function challenge() {
  const digits = [
    "7555557",
    "2622227",
    "7117447",
    "7117117",
    "5557111",
    "7447117",
    "7447557",
    "7111122",
    "7557557",
    "7557117",
  ];
  const answer = String(randomInt(10000, 100000));
  const w = 480,
    h = 200;
  const pixels = Buffer.alloc((w + 1) * h, 255);
  for (let y = 0; y < h; y++) {
    const row = y * (w + 1);
    pixels[row] = 0;
    for (let x = 0; x < w; x++) {
      const i = Math.floor((x - 50) / 80);
      const a = Math.floor((x - 50 - i * 80) / 18),
        b = Math.floor((y - 37) / 18);
      if (i >= 0 && i < 5 && a < 3 && Number(digits[answer[i]][b]) & (4 >> a))
        pixels[row + x + 1] = 0;
    }
  }
  const int = (x) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(x);
    return b;
  };
  const chunk = (tag, data) => {
    const body = Buffer.concat([Buffer.from(tag), data]);
    return Buffer.concat([int(data.length), body, int(crc32(body))]);
  };
  return {
    answer,
    image: {
      name: "test.png",
      mime: "image/png",
      data: Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"),
        chunk(
          "IHDR",
          Buffer.concat([int(w), int(h), Buffer.from([8, 0, 0, 0, 0])]),
        ),
        chunk("IDAT", deflateSync(pixels)),
        chunk("IEND", Buffer.alloc(0)),
      ]).toString("base64"),
    },
  };
}
