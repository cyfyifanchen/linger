import { defineMessages } from "@/i18n/messages";

/** The Wiki pages: the Profile and Wiki tabs, collections and sidebar trees. */
export const wikiMessages = defineMessages("wiki", {
  // The Wiki home: its two tabs and the overview of generated pages.
  title: "Wiki",
  views: "Wiki views",
  profileTab: "Profile",
  loadingProfile: "Loading Profile…",
  backToWiki: "Back to Wiki",
  viewAll: "View all",
  pagesUnavailable: "Pages are unavailable.",
  dailyReport: "Daily report",
  reportsUnavailable: "Reports are unavailable.",
  noDailyReports: "Linger writes one each night from your day.",
  noProjects:
    "Projects appear as Linger learns from your chats, meetings and Library pages.",
  noTopics:
    "Topics appear as Linger learns from your chats, meetings and Library pages.",
  noPeople:
    "People appear as Linger learns from your chats, meetings and Library pages.",
  noCompanies:
    "Companies appear as Linger learns from your chats, meetings and Library pages.",

  // Collections and the directory beside an opened page.
  timeline: "Timeline",
  projects: "Projects",
  topics: "Topics",
  people: "People",
  companies: "Companies",
  collectionUnavailable: "Wiki collection unavailable.",
  searchProjects: "Search projects",
  searchTopics: "Search topics",
  searchPeople: "Search people",
  searchCompanies: "Search companies",
  noProjectsMatch: "No projects match “{query}”.",
  noTopicsMatch: "No topics match “{query}”.",
  noPeopleMatch: "No people match “{query}”.",
  noCompaniesMatch: "No companies match “{query}”.",
  noGeneratedProjects: "No generated projects yet.",
  noGeneratedTopics: "No generated topics yet.",
  noGeneratedPeople: "No generated people yet.",
  noGeneratedCompanies: "No generated companies yet.",
  projectFiles: "Projects files",
  topicFiles: "Topics files",
  peopleFiles: "People files",
  companyFiles: "Companies files",
  directory: "Wiki directory",
  loadingDocuments: "Loading Wiki Documents…",
  documentsUnavailable: "Wiki Documents are unavailable.",
  retryWiki: "Retry Wiki",
  keep: "Keep",
  keepPage: "Keep {title}",
  deletePage: "Delete {title}",

  // The sidebar trees: generated pages and Meetings.
  pages: "Pages",
  noGeneratedPages: "No generated pages yet.",
  meetingsTree: "Meetings tree",
  expandMeetings: "Expand Meetings",
  collapseMeetings: "Collapse Meetings",
  openMeetings: "Open Meetings",
  loadingMeetings: "Loading Meetings…",
  retryMeetings: "Retry Meetings",
  meetingsUnavailable: "Meetings are unavailable.",
  noMeetings: "No completed meetings yet.",
  meetingsOn: "Meetings on {date}",
  meetingLabel: "Meeting {date} {time}",
  meetingTitle: "Meeting · {date} {time}",
  meetingWhen: "Meeting {when}",

  // Daily and Weekly report cards.
  openTimelineToRead: "Open the timeline to read this report.",
  openDaily: "Open Daily for {day}",
  openWeekly: "Open Weekly for {day}",
  next: "Next",

  // The Profile tab.
  background: "Background",
  employment: "Employment",
  ongoingPeriod: "Present",
  education: "Education",
  communicationStyle: "Communication style",
  workingStyle: "Working style",
  preferences: "Preferences",
  writingStyle: "Writing style",
  profileChanged:
    "Your Profile changed while you were editing, perhaps because Another Me updated it. Cancel to see the latest version, then edit again.",
  retryProfile: "Retry Profile",
  organization: "Organization",
  email: "Email",
  profileDetails: "Profile details",
  updatingProfile: "Another Me is updating your profile",
  profileContent: "Profile content",
  profileSection: "Profile section",
  gettingToKnowYou: "Getting to know you…",

  // Onboarding while the Profile or Wiki is still empty.
  profileIntroTitle: "Let Linger get to know you",
  profileIntroBody:
    "Add a source and Linger starts on your profile right away: who you are, what you work on and how you like to work.",
  sourceAccounts: "Connect an account",
  sourceAccountsHint: "Mail, calendar, GitHub, Notion, Slack and more",
  sourceFiles: "Upload files",
  sourceFilesHint: "A CV, bio or notes. PDF, Word or text",
  dailyTile: "Written each night",
  projectsTile: "What you're working on",
  topicsTile: "What keeps coming up",
  peopleTile: "Who you work with",
  companiesTile: "Customers, partners and vendors",
  feedPrompt: "Give Linger something to read",
  feedHint: "Your Wiki fills in from these.",
  dailyFirstReport:
    "Your first report arrives around midnight: what you decided, who you met and what's still open.",
  feedChat: "Chat with Linger",
  feedChatHint: "Read in the nightly update",
  feedMeeting: "Record a meeting",
  feedMeetingHint: "Start one from New Meeting in your chats",
  feedPage: "Add a Library page",
  feedPageHint: "Read in the nightly update",
  dailyIntroTitle: "Reports arrive each night",
  dailyIntroBody:
    "Around midnight, Linger writes a short summary of your day: your chats, meetings and the pages you worked on.",
  projectsIntroTitle: "Projects fill in as you work",
  projectsIntroBody:
    "Linger starts a page for each thing you're working on, and keeps it current as it learns from your chats, meetings and Library pages.",
  topicsIntroTitle: "Topics fill in as you work",
  topicsIntroBody:
    "Subjects that keep coming up in your work get a page of their own, with what was said and decided about them.",
  peopleIntroTitle: "People fill in as you work",
  peopleIntroBody:
    "Everyone you work with gets a page: who they are, what you've worked on together and what you last discussed.",
  companiesIntroTitle: "Companies fill in as you work",
  companiesIntroBody:
    "Customers, partners and vendors get a page with the conversations and documents that mention them.",
  profileEmpty: "Your profile is not available yet.",
  editProfile: "Edit profile",
  editYourProfile: "Edit your profile",
  editProfileForm: "Edit Profile",
  editHint:
    "Use the standard <code>##</code> sections (at least one must have content; empty sections are hidden). Under Background, <code>### Employment</code> and <code>### Education</code> (or <code>### Timeline</code>) list <code>- years · organization</code> entries (or <code>- organization</code> when years are unknown) newest first with years only (<code>2021</code> start, <code>–2013</code> end, <code>2021–Present</code> or <code>Present</code> ongoing); any other <code>###</code> starts a point.",
  profileMarkdown: "Profile Markdown",

  // The Sources row of the Profile infobox.
  sources: "Sources",
  sourcesHint: "Another Me learns from these to write this page",
  profileSources: "Profile sources",
  connectSource: "Connect {app}",
  reconnectSource: "Reconnect {app}",
  connectedSource: "{app} · {account} — connected",
  connectedAccount: "Connected account",
  addSource: "Add source",

  // A refresh that is writing pages, or paused after a failure.
  writingWiki: "Another Me is writing your Wiki",
  updatePaused: "Wiki couldn't update right now.",
  updatePausedComputerOffline:
    "Wiki hasn't updated because your Computer was offline. Open Linger on your Computer to resume.",
  updatePausedSignIn:
    "Wiki update paused — sign in to your local Runtime to resume.",
  updatePausedIncompatible:
    "Wiki update paused — update your local Runtime or check its model setting.",
  updatePausedRuntimeUnavailable:
    "Wiki update paused — your local Runtime isn't ready right now.",
  openComputerSettings: "Open Settings › Computers",
  dismissUpdateNotice: "Dismiss Wiki update notice",

  // A page the running refresh has written but not published.
  notWrittenYet: "This page is not written yet.",
  notPublished: "This page was not published.",
  notPublishedHint: "Not published yet. This page may still change.",
  generating: "Generating",

  // Links between Wiki pages.
  linkNotWikiPage: "This link does not point to an available Wiki page.",
  linkCouldNotOpen:
    "This linked Wiki page could not be opened. It may be unavailable or you may no longer have access. Please try again.",
});
