import { defineMessages } from "@/i18n/messages";

/**
 * The asks TeamHub writes on the cards it posts for an Agent, worded on the
 * client from the card's kind and fields.
 */
export const cardPromptsMessages = defineMessages("cardPrompts", {
  profileSetupApps:
    "Before I help with replies and follow-ups, I'd like to get to know you. The quickest way is to let me see where you talk about work — one account is enough.",
  profileSetupWebSearch:
    "Want faster, cleaner web search? Add a free API key from Exa or Tavily, or skip for now.",
  profileSetupSources:
    "Do you have a personal website or portfolio? Paste a link, or upload your resume and work samples.",
  providerKey: "This key enables connected apps for this deployment.",
  providerKeyApp: "This key connects {app} for this deployment.",
  searchKeyMissing: "Add a key for {backend} or another search provider.",
  searchKeyRejected:
    "{backend} refused the saved API key. Please add a new key so I can search the web.",
  searchKeyFreeLimit:
    "The free {backend} trial is used up. Please add a {backend} API key so I can keep searching.",
  searchKeyFreeLimitSuggested:
    "The free web search trial is used up. Please add a web search API key so I can keep searching; {backend} is suggested.",
  searchKeySetupTip:
    "Add a web search API key for faster, cleaner results; this won't block your task.",
  searchKeyQuotaTip:
    "{backend} ran out of quota. Add another provider's key below or top up to keep searching; this won't block your task.",
  webSiteAuth: "Allow signed-in browser access to {site}?",
  roomCreation: "Create Room “{name}”",
  agentCreate: "Create Agent “{name}”",
  agentChange: "Change Agent “{name}”",
});
