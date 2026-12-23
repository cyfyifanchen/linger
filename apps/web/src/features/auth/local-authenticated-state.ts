import type { QueryClient } from "@tanstack/react-query";

import { clearLastModelsComputer } from "@/features/local-models/last-models-computer";
import { clearAllChatNoticeDismissals } from "@/features/rooms/chat/chat-notice-dismissal";
import { invalidateDocumentCopyChecks } from "@/features/rooms/documents/room-document-local-copies";
import { clearRoomDrafts } from "@/features/rooms/room-drafts";
import { clearTeamHubQueries } from "@/features/rooms/room-queries";
import { clearGlobalSearchHistory } from "@/features/search/global-search-recent";
import { clearAllWikiRefreshDismissals } from "@/features/wiki/wiki-refresh-dismissal";

export function clearLocalAuthenticatedState(queryClient: QueryClient) {
  clearTeamHubQueries(queryClient);
  invalidateDocumentCopyChecks();
  clearRoomDrafts();
  clearGlobalSearchHistory();
  clearLastModelsComputer();
  clearAllChatNoticeDismissals();
  clearAllWikiRefreshDismissals();
}
