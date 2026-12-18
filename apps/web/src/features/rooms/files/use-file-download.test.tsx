import { renderHook, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { expect, it, vi } from "vitest";

import {
  useFileDownload,
  type FileDownloadRequestOptions,
} from "./use-file-download";

it("keeps a download started as soon as the preview enables it", async () => {
  const download = vi
    .fn<(options: FileDownloadRequestOptions) => Promise<Blob>>()
    .mockRejectedValue(new Error("Download failed"));
  const { result, rerender } = renderHook(
    (enabled: boolean) => {
      const { start, state } = useFileDownload({
        download: enabled ? download : undefined,
        filename: "report.pdf",
      });
      // Start in the first commit with an active control, before passive cleanup.
      useLayoutEffect(() => start?.(), [start]);
      return state;
    },
    { initialProps: false },
  );

  rerender(true);

  expect(download).toHaveBeenCalledOnce();
  expect(download.mock.calls[0]![0].signal.aborted).toBe(false);
  await waitFor(() => expect(result.current.status).toBe("error"));
});
