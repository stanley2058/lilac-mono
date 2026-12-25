import { spyOn } from "bun:test";
import { closeSync } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";

/** Breaks the real file or its directory right after the next temporary file is flushed. */
export function faultAfterSync(fault: (file: FileHandle) => void | Promise<void>): Disposable {
  const open = fs.open;
  return spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const file = await open(...args);
    const sync = file.sync.bind(file);
    file.sync = async () => {
      await sync();
      await fault(file);
    };
    return file;
  });
}

/** The next temporary file cannot be written, although it can still be synced and closed. */
export function writeFault(): Disposable {
  const open = fs.open;
  return spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    await (await open(...args)).close();
    return await open(args[0], "r");
  });
}

/** The descriptor is gone, so only the close fails. */
export function closeFault(): Disposable {
  return faultAfterSync((file) => closeSync(file.fd));
}

/** The directory is now a file, so the rename and the removal both fail. */
export function replacedDirectoryFault(directory: string): Disposable {
  return faultAfterSync(async () => {
    await fs.rename(directory, `${directory}.moved`);
    await fs.writeFile(directory, "");
  });
}
