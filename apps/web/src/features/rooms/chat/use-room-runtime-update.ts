import { useMutation, useQueryClient } from "@tanstack/react-query";

import { tenantLocalModelsQueryKey } from "@/features/local-models/local-models-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import type { AgentRuntimeUpdateInput } from "../members/edit-agent-runtime-dialog";
import {
  anotherMeQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "../room-queries";

export interface RoomRuntimeContext {
  client: TeamHubClient;
  currentActorId?: string;
  registration: TeamHubTenantAgent;
  roomId?: string;
  tenantId: string;
}

export function canEditAgentRuntime({
  currentActorId,
  registration,
}: Pick<RoomRuntimeContext, "currentActorId" | "registration">) {
  return Boolean(
    currentActorId && registration.created_by.id === currentActorId,
  );
}

export function useRoomRuntimeUpdate(
  { client, registration, roomId, tenantId }: RoomRuntimeContext,
  onClose: () => void,
  validate?: (input: AgentRuntimeUpdateInput) => Promise<void>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: AgentRuntimeUpdateInput) => {
      if (validate) await validate(input);
      return teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          params: { path: { tenantId, agentId: registration.actor.id } },
          body: {
            ...input,
            expected_configuration_revision:
              registration.configuration_revision,
          },
        }),
      );
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(
        tenantAgentsQueryKey(tenantId),
        (current: { items: TeamHubTenantAgent[] } | undefined) =>
          current
            ? {
                ...current,
                items: current.items.map((item) =>
                  item.actor.id === updated.actor.id
                    ? { ...item, ...updated }
                    : item,
                ),
              }
            : current,
      );
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: anotherMeQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantLocalModelsQueryKey(tenantId),
        }),
      ]);
      if (roomId) {
        void teamHubDone(
          client.api.POST("/v0/rooms/{roomId}/presence", {
            params: { path: { roomId } },
          }),
        ).catch(() => {});
      }
      onClose();
    },
  });
}
