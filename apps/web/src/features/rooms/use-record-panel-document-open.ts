import { useMutation, useQueryClient } from "@tanstack/react-query";
import { teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

// Only explicit selections count. A panel can mount on delivery or be restored
// from storage, and selecting an already mounted file needs no new session.
export function useRecordPanelDocumentOpen() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { mutate } = useMutation({
    mutationFn: (documentId: string) =>
      teamHubDone(
        client.api.POST("/v0/documents/{documentId}/recent-open", {
          params: { path: { documentId } },
        }),
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: ["teamhub", "library-documents", "recent"],
      }),
  });
  return mutate;
}
