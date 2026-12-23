import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";

/** The read-only page of one meeting. */
export function meetingPath(tenantId: string, meetingId: string) {
  return `/t/${encodeURIComponent(tenantId)}/library/meetings?entry=${encodeURIComponent(meetingId)}`;
}

/** Query key for the authenticated Human's Meetings list in one Tenant. */
export function meetingsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "personal-memory", "meetings"] as const;
}

/**
 * TeamHub refreshes the list and any open meeting on a meetings hint.
 * The timer covers missed hints and older servers. A chat card passes `until` to stop refreshing once it holds.
 */
export function useMeetings(
  tenantId: string,
  until?: (meetings: TeamHubMemoryEntry[]) => boolean,
) {
  const { client } = useTeamHubRuntime();
  return useQuery({
    queryFn: () => listEveryMeetingPage(client, tenantId),
    queryKey: meetingsQueryKey(tenantId),
    staleTime: 15_000,
    refetchInterval: (query) =>
      until && query.state.data && until(query.state.data) ? false : 15_000,
  });
}

/**
 * Hides a meeting from the caller's own Meetings; others who can read it
 * still see it, and what Memory already took in stays.
 */
export function useHideMeeting(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const key = meetingsQueryKey(tenantId);
  return useMutation({
    mutationFn: (captureId: string) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}",
          { params: { path: { tenantId, captureSessionId: captureId } } },
        ),
      ),
    onSuccess: (_, captureId) => {
      queryClient.setQueryData<TeamHubMemoryEntry[]>(key, (entries) =>
        entries?.filter((entry) => entry.meeting?.capture_id !== captureId),
      );
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

async function listEveryMeetingPage(client: TeamHubClient, tenantId: string) {
  const items: TeamHubMemoryEntry[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  while (true) {
    const page = await teamHubData(
      client.api.GET("/v0/tenants/{tenantId}/memory", {
        params: {
          path: { tenantId },
          query: { ...(cursor ? { cursor } : {}), kind: "meeting", limit: 100 },
        },
      }),
    );
    items.push(...page.items);
    if (!page.next_cursor) return items;
    if (seenCursors.has(page.next_cursor)) {
      throw new Error("Memory pagination returned a repeated cursor.");
    }
    seenCursors.add(page.next_cursor);
    cursor = page.next_cursor;
  }
}
