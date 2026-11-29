import { mkdir, readFile, writeFile } from 'node:fs/promises';

const source = await readFile(new URL('../assets/icon.ico', import.meta.url));
const output = new URL('../extension/icons/', import.meta.url);
await mkdir(output, { recursive: true });

// The ICO stores the four toolbar and extension sizes as PNG entries.
const count = source.readUInt16LE(4);
for (let index = 0; index < count; index += 1) {
    const entry = 6 + index * 16;
    const size = source[entry];
    const length = source.readUInt32LE(entry + 8);
    const start = source.readUInt32LE(entry + 12);
    await writeFile(
        new URL(`icon${size}.png`, output),
        source.subarray(start, start + length),
    );
}
