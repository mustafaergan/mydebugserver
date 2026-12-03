// Draws images/icon.png (256x256) without any dependency: node scripts/make-icon.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const S = 256, SS = 4;
const BLUE = [47, 111, 237], WHITE = [255, 255, 255], YELLOW = [255, 205, 58];

function roundRect(x, y, w, h, r) {
    return (px, py) => {
        const dx = Math.max(x + r - px, 0, px - (x + w - r));
        const dy = Math.max(y + r - py, 0, py - (y + h - r));
        return px >= x && px <= x + w && py >= y && py <= y + h && dx * dx + dy * dy <= r * r;
    };
}
function circle(cx, cy, r) {
    return (px, py) => (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
}
function triangle(ax, ay, bx, by, cx, cy) {
    const sign = (x1, y1, x2, y2, x3, y3) => (x1 - x3) * (y2 - y3) - (x2 - x3) * (y1 - y3);
    return (px, py) => {
        const d1 = sign(px, py, ax, ay, bx, by), d2 = sign(px, py, bx, by, cx, cy), d3 = sign(px, py, cx, cy, ax, ay);
        return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
    };
}

// later shapes paint over earlier ones
const shapes = [
    [roundRect(16, 16, 224, 224, 52), BLUE],
    [roundRect(52, 58, 152, 52, 14), WHITE],
    [circle(80, 84, 9), BLUE],
    [roundRect(104, 78, 44, 12, 6), BLUE],
    [roundRect(52, 126, 96, 52, 14), WHITE],
    [circle(80, 152, 9), BLUE],
    [roundRect(104, 146, 26, 12, 6), BLUE],
    [triangle(150, 118, 150, 210, 222, 164), BLUE],
    [triangle(162, 136, 162, 196, 208, 166), YELLOW],
];

const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) {
    raw[y * (S * 4 + 1)] = 0;
    for (let x = 0; x < S; x++) {
        let r = 0, g = 0, b = 0, a = 0;
        for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
            const px = x + (sx + 0.5) / SS, py = y + (sy + 0.5) / SS;
            let color;
            for (const [inside, c] of shapes) if (inside(px, py)) color = c;
            if (color) { r += color[0]; g += color[1]; b += color[2]; a++; }
        }
        const o = y * (S * 4 + 1) + 1 + x * 4;
        if (a) { raw[o] = r / a; raw[o + 1] = g / a; raw[o + 2] = b / a; }
        raw[o + 3] = Math.round(255 * a / (SS * SS));
    }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});
function crc(buf) {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6;
const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
]);
const out = path.join(__dirname, '..', 'images', 'icon.png');
fs.writeFileSync(out, png);
console.log(out, png.length);
