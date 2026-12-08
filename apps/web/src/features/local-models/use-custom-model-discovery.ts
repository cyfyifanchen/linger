import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  deriveCustomHostHeadroom,
  isCustomUnsupportedError,
  selectSweetSpotQuant,
} from "./custom-model-rules";
import { customModelsMessages as cm } from "./custom-models.messages";
import {
  type CustomModelHub,
  type CustomModelProbeRepo,
  type CustomModelProbeRequest,
  type CustomModelProbeResponse,
  type CustomModelQuantVariant,
  type CustomModelSearchFormat,
  type CustomModelSearchHub,
  customModelSearchQueryOptions,
  probeLocalComputerCustomModel,
} from "./custom-models-queries";
import type { LocalModelsView } from "./local-models-queries";
import type { CustomModelLifecycle } from "./use-custom-model-lifecycle";

interface ProbeRequest extends CustomModelProbeRequest {
  hub: CustomModelHub;
}

interface ActiveProbe {
  matchedFileName?: string;
  repo: Pick<CustomModelProbeRepo, "hub" | "repo_id" | "revision">;
  response: CustomModelProbeResponse;
  selectedQuantId: string;
  tokenError?: string;
}

interface CustomModelDiscoveryOptions {
  enabled: boolean;
  preflight: CustomModelLifecycle["preflight"];
  supportsMlx: boolean;
  tenantId: string;
  view: LocalModelsView;
}

export type CustomModelDiscovery = ReturnType<typeof useCustomModelDiscovery>;

export function useCustomModelDiscovery({
  enabled,
  preflight,
  supportsMlx,
  tenantId,
  view,
}: CustomModelDiscoveryOptions) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const computerId = view.computer.computer_id;
  // The inspector's GGUF search updates the catalog filters and omnibox together.
  const [hub, setHub] = useState<CustomModelSearchHub>("all");
  const [formatFilter, setFormatFilter] =
    useState<CustomModelSearchFormat>("compatible");
  const [omniboxInput, setOmniboxInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [activeProbe, setActiveProbe] = useState<ActiveProbe | null>(null);
  // The token only lives in this tab and applies to the repository that accepted it.
  const [transientToken, setTransientToken] = useState<{
    repoKey: string;
    token: string;
  } | null>(null);

  const effectiveFormatFilter: CustomModelSearchFormat =
    !supportsMlx && formatFilter === "mlx" ? "gguf" : formatFilter;

  const search = useQuery({
    ...customModelSearchQueryOptions(client, tenantId, computerId, {
      format: effectiveFormatFilter,
      hub,
      limit: 20,
      query: searchQuery,
    }),
    enabled: view.available && enabled,
  });

  const probeMutation = useMutation({
    mutationFn: (request: ProbeRequest) =>
      probeLocalComputerCustomModel(client, tenantId, computerId, request),
    onError: preflight.onProbeError,
    onMutate: preflight.onProbeStart,
    onSuccess: (response, request) => {
      const nextHost = deriveCustomHostHeadroom(view, response.host);
      const variants = response.quant_variants ?? [];
      const chosen = selectSweetSpotQuant(variants, nextHost, {
        matchedFileName: request.file_name,
        recommendedVariantId: response.recommended_variant_id,
        selectedQuantId: response.selected_quant_id,
      });

      // A gated or incompatible response can omit the repository metadata.
      const repo = {
        hub: response.repo?.hub ?? response.hub ?? request.hub,
        repo_id: response.repo?.repo_id || response.repo_id || request.target,
        revision: response.repo?.revision ?? request.revision,
      };
      if (response.outcome === "ready" && request.token) {
        setTransientToken({
          repoKey: `${repo.hub}:${repo.repo_id}`,
          token: request.token,
        });
      }

      const tokenError =
        response.outcome === "gated" && request.token
          ? t(cm.tokenRejectedError, {
              status: response.hub_http_status ?? 401,
            })
          : undefined;

      setActiveProbe({
        matchedFileName: request.file_name,
        response,
        selectedQuantId: chosen?.id ?? variants[0]?.id ?? "",
        repo,
        tokenError,
      });
    },
  });

  function runProbe(request: ProbeRequest) {
    setTransientToken(null);
    probeMutation.mutate(request);
  }

  function handleSearchGguf(query: string) {
    setOmniboxInput(query);
    setHub("all");
    setFormatFilter("gguf");
    setSearchQuery(query);
  }

  function handleSelectQuant(quantId: string) {
    preflight.clearDownloadError();
    setActiveProbe((current) =>
      current ? { ...current, selectedQuantId: quantId } : null,
    );
  }

  function handleStartDownload(
    variant: CustomModelQuantVariant,
    acceptedRisk: boolean,
  ) {
    const repo = activeProbe?.response.repo;
    if (!repo) return;
    const repoKey = `${repo.hub}:${repo.repo_id}`;
    const token =
      transientToken?.repoKey === repoKey ? transientToken.token : undefined;
    preflight.startDownload({
      files: variant.files.map((file) => file.path),
      force_memory: acceptedRisk,
      hub: repo.hub,
      ...(variant.mmproj_file ? { mmproj: variant.mmproj_file } : {}),
      repo_id: repo.repo_id,
      ...(activeProbe.repo.revision
        ? { revision: activeProbe.repo.revision }
        : {}),
      ...(token ? { token } : {}),
      variant_id: variant.id,
    });
  }

  return {
    searchUnsupported: isCustomUnsupportedError(search.error),
    catalog: {
      effectiveFormatFilter,
      hub,
      omniboxInput,
      probing: probeMutation.isPending,
      runProbe,
      search,
      searchQuery,
      selectedRepo: activeProbe?.repo,
      setFormatFilter,
      setHub,
      setOmniboxInput,
      setSearchQuery,
    },
    inspector: {
      activeProbe,
      onSearchGguf: handleSearchGguf,
      onSelectQuant: handleSelectQuant,
      onStartDownload: handleStartDownload,
      onUnlockRepo: runProbe,
      probing: probeMutation.isPending,
    },
  };
}
