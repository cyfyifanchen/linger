import fs from "node:fs/promises";
import { isNodeError } from "@linger/service-kit";

export async function symlinkDirectory(
  target: string,
  link: string,
  ctx: { skip: () => void },
): Promise<boolean> {
  try {
    await fs.symlink(
      target,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
  } catch (error) {
    if (
      process.platform === "win32" &&
      (isNodeError(error, "EPERM") || isNodeError(error, "EACCES"))
    ) {
      ctx.skip();
      return false;
    }
    throw error;
  }
  return true;
}

export async function trySymlinkFile(
  target: string,
  link: string,
): Promise<boolean> {
  try {
    await fs.symlink(target, link, "file");
  } catch (error) {
    if (
      process.platform === "win32" &&
      (isNodeError(error, "EPERM") || isNodeError(error, "EACCES"))
    ) {
      return false;
    }
    throw error;
  }
  return true;
}
