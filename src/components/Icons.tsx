// @ts-nocheck

export const createIcon = (svgContent) => ({ className, ...props }) => (
  <svg {...props} className={className ? `shrink-0 ${className}` : "shrink-0 w-4 h-4"} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    {svgContent}
  </svg>
);

export const IconAppearance = createIcon(<><circle cx="12" cy="12" r="9" /><path d="M12 3v18a9 9 0 0 0 0-18Z" fill="currentColor" stroke="none" /></>);
export const IconCanvas = createIcon(<><rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="5" width="7" height="6" rx="1.6"/><rect x="5" y="14" width="8" height="7" rx="1.6"/><rect x="17" y="15" width="4" height="4" rx="1.1"/></>);
export const IconArrowRight = createIcon(<path d="M4 12h16m-7-7 7 7-7 7" />);
export const IconArrowLeft = createIcon(<path d="M20 12H4m7-7-7 7 7 7" />);
export const IconWrapText = createIcon(<path d="M3 6h18M3 12h15a3 3 0 1 1 0 6h-4m0 0 2-2m-2 2 2 2M3 18h7" />);
export const IconFoldVertical = createIcon(<path d="M12 22v-6m0-8V2M4 12h2m4 0h4m4 0h2m-5 7-3-3-3 3m6-14-3 3-3-3" />);
export const IconUnfoldVertical = createIcon(<path d="M12 22v-6m0-8V2M4 12h2m4 0h4m4 0h2m-5 4-3 3-3-3m6-8-3-3-3 3" />);
export const IconConversation = createIcon(<><path d="M7 4h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H9l-5 3v-4a4 4 0 0 1-1-3V8a4 4 0 0 1 4-4Z"/><path d="M8 9h8m-8 4h5"/></>);
export const IconFocusView = createIcon(<><path d="M3 9V5a2 2 0 0 1 2-2h4m6 0h4a2 2 0 0 1 2 2v4m0 6v4a2 2 0 0 1-2 2h-4m-6 0H5a2 2 0 0 1-2-2v-4"/><rect x="8" y="8" width="8" height="8" rx="2"/></>);
export const IconCalculate = createIcon(<><rect x="3" y="2.5" width="18" height="19" rx="4" /><path d="M7 7h10M7 12h4m-2-2v4m4-2h4m-10 4 3 3m0-3-3 3m6-3h4m-4 3h4" /></>);
export const IconParameter = createIcon(<><path d="M3 7h4m4 0h10M3 17h10m4 0h4" /><circle cx="9" cy="7" r="2.6" /><circle cx="15" cy="17" r="2.6" /></>);
export const IconCondition = createIcon(<><path d="m12 2 9.5 10-9.5 10L2.5 12Z" /><path d="m8.5 12 2.3 2.3 4.7-4.8" /></>);
export const IconStructure = createIcon(<><rect x="8" y="3" width="8" height="5" rx="1.5" /><rect x="2" y="16" width="7" height="5" rx="1.5" /><rect x="15" y="16" width="7" height="5" rx="1.5" /><path d="M12 8v4m-6.5 4v-2.5A1.5 1.5 0 0 1 7 12h10a1.5 1.5 0 0 1 1.5 1.5V16" /></>);
export const IconTestTube = createIcon(<><path d="m14 3 7 7m-5.5-5.5L4 16a3.2 3.2 0 0 0 4.5 4.5L20 9"/><path d="M9 11h8"/></>);
export const IconRunTests = createIcon(<path d="M6.5 4.7c0-1 1.1-1.6 2-1l11 7.2a1.3 1.3 0 0 1 0 2.2l-11 7.2a1.3 1.3 0 0 1-2-1Z" />);
export const IconRelations = createIcon(<><rect x="3" y="9" width="6" height="6" rx="1.5"/><rect x="15" y="3" width="6" height="6" rx="1.5"/><rect x="15" y="15" width="6" height="6" rx="1.5"/><path d="M9 12h1q2 0 2-2V8a2 2 0 0 1 2-2h1m-6 6h1q2 0 2 2v2a2 2 0 0 0 2 2h1"/></>);
export const IconFile = createIcon(<><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" /><polyline points="13 2 13 9 20 9" /></>);
export const IconCheck = createIcon(<polyline points="20 6 9 17 4 12" />);
export const IconSettings = createIcon(<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" /></>);
export const IconTerminal = createIcon(<><rect x="2.5" y="4" width="19" height="16" rx="3" /><path d="m6.5 9 3 3-3 3M13 15h4" /></>);
export const IconDiff = createIcon(<><rect x="2" y="4" width="20" height="16" rx="3" /><path d="M12 4v16M5 12h4m6 0h4m-2-2v4" /></>);
export const IconNote = createIcon(<><path d="M4 6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v8l-7 7H7a3 3 0 0 1-3-3Z" /><path d="M13 21v-4a3 3 0 0 1 3-3h4M8 8h8m-8 4h3" /></>);
export const IconTableGrid = createIcon(<><rect x="2.5" y="4" width="19" height="16" rx="3" /><path d="M3 9h18m-18 5.5h18M9 9v11" /></>);
export const IconPaperclip = createIcon(<path d="m19 11-8.9 8.5a5 5 0 0 1-7-7.2l9.8-9.1a4 4 0 0 1 5.6 5.7l-9.1 8.4a2 2 0 0 1-2.8-2.9L15 6.6" />);
export const IconPan = createIcon(<path d="M8 13V6a1.6 1.6 0 0 1 3.2 0v4-6a1.6 1.6 0 0 1 3.2 0v6-4a1.6 1.6 0 0 1 3.2 0v5-2a1.6 1.6 0 0 1 3.2 0v5a7 7 0 0 1-7 7h-2a6 6 0 0 1-4.8-2.4l-3.8-5a1.7 1.7 0 0 1 2.4-2.4L8 13Z" />);
export const IconMinus = createIcon(<path d="M5 12h14" />);
export const IconConnector = createIcon(<><path d="M7 3v4m10-4v4M5 7h14v3a7 7 0 0 1-14 0ZM12 17v4"/><path d="M9 11h6"/></>);
export const IconSidebar = createIcon(<><rect x="2.5" y="4" width="19" height="16" rx="3" /><path d="M9 4v16M5.5 8h.5m-.5 4h.5" /></>);
export const IconColumns = createIcon(<><rect x="3" y="3" width="18" height="18" rx="2" ry="2" /><line x1="12" y1="3" x2="12" y2="21" /></>);
export const IconClose = createIcon(<><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></>);
export const IconImageIcon = createIcon(<><rect x="3" y="3" width="18" height="18" rx="2" ry="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" /></>);
const subagentHead = <>
  <rect x="3" y="4" width="18" height="16" rx="5.5" />
  <path d="M12 1.5V4M1 10v4M23 10v4" />
</>;
const SubagentOpen = createIcon(<>{subagentHead}<path d="M8.25 10.5v3M15.75 10.5v3M8 22.5l2-2.5h4l2 2.5" /></>);
const SubagentClosed = createIcon(<>{subagentHead}<path d="M6.5 12q1.75 2 3.5 0M14 12q1.75 2 3.5 0M9 22.5h6" /></>);
export function IconSubagent({ closed = false, className = "size-4", ...props }) {
  const Icon = closed ? SubagentClosed : SubagentOpen;
  return <Icon className={className} aria-hidden="true" {...props} />;
}
export const IconChat = createIcon(<><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></>);
export const IconCloud = createIcon(<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />);
export const IconGlobe = createIcon(<><circle cx="12" cy="12" r="10" /><line x1="2" y1="12" x2="22" y2="12" /><path d="M12 2a15.3 15.3 0 0 1 0 20" /><path d="M12 2a15.3 15.3 0 0 0 0 20" /></>);
export const IconChevronUp = createIcon(<polyline points="18 15 12 9 6 15" />);
export const IconChevronDown = createIcon(<polyline points="6 9 12 15 18 9" />);
export const IconChevronRight = createIcon(<polyline points="9 18 15 12 9 6" />);
export const IconCode = createIcon(<><polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" /></>);
export const IconAt = createIcon(<><circle cx="12" cy="12" r="4" /><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" /></>);
export const IconPlus = createIcon(<><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></>);
export const IconCube = createIcon(<path d="M12 2 3 7v10l9 5 9-5V7l-9-5ZM3 7l9 5 9-5M12 12v10" />);
export const IconEllipsis = createIcon(<><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>);
export const IconPin = createIcon(<><path d="m16 3 5 5-3 1-4 4v3l-2 2-6-6 2-2h3l4-4z" /><path d="m9 15-6 6" /></>);
export const IconArrowUp = createIcon(<path d="M12 20V4m-7 7 7-7 7 7" />);
export const IconQueue = createIcon(<>
  <path d="M3 5h17M3 11h7M3 17h5" />
  <circle cx="16.5" cy="15.5" r="5.5" />
  <path d="M16.5 12.75v3l1.9 1.1" />
</>);
export const IconGuide = createIcon(<>
  <circle cx="12" cy="12" r="9.5" />
  <path d="m16.5 7.5-2.8 6.2-6.2 2.8 2.8-6.2Z" />
  <path d="m16.5 7.5-2.8 6.2-3.4-3.4Z" fill="currentColor" stroke="none" />
</>);
export const IconRecall = createIcon(<>
  <path d="m9 4-6 6 6 6M3 10h12a6 6 0 0 1 6 6v2" />
  <path d="M4 20h11" />
</>);
export const IconDiscard = createIcon(<>
  <path d="M3 6.5h18M9 6V4a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 4v2M5.5 6.5l.85 13a2 2 0 0 0 2 1.9h7.3a2 2 0 0 0 2-1.9l.85-13" />
  <path d="M10 10.5V17m4-6.5V17" />
</>);
export const IconDownload = createIcon(<path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />);
export const IconPhone = createIcon(<><rect x="5.5" y="2" width="13" height="20" rx="3" /><path d="M10.5 18.5h3" /></>);
export const IconExpand = createIcon(<><polyline points="15 3 21 3 21 9" /><polyline points="9 21 3 21 3 15" /><line x1="21" y1="3" x2="14" y2="10" /><line x1="3" y1="21" x2="10" y2="14" /></>);
export const IconExternalLink = createIcon(<><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /><polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" /></>);
export const IconSearch = createIcon(<><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></>);
export const IconInfo = createIcon(<><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></>);
export const IconCircleHelp = createIcon(<><circle cx="12" cy="12" r="10" /><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4" /><path d="M12 17h.01" /></>);
export const IconTrash = createIcon(<><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></>);
export const IconListChecks = createIcon(<>
  <path d="m3 7 2 2 4-4" />
  <path d="m3 17 2 2 4-4" />
  <path d="M13 6h8" />
  <path d="M13 12h8" />
  <path d="M13 18h8" />
</>);
export const IconShield = createIcon(<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />);
export const IconBook = createIcon(<><path d="M12 6C9 4 6 3.8 2 5v14c4-1.2 7-1 10 1 3-2 6-2.2 10-1V5c-4-1.2-7-1-10 1Zm0 0v14" /></>);
export const IconZap = createIcon(<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />);
export const IconFileText = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /><polyline points="10 9 9 9 8 9" /></>);
export const IconFileCode = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><polyline points="10 13 8 15 10 17" /><polyline points="14 13 16 15 14 17" /></>);
export const IconFileMarkdown = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><polyline points="7 17 7 12 10 15 13 12 13 17" /><line x1="16" y1="12" x2="16" y2="17" /><polyline points="14.5 15.5 16 17 17.5 15.5" /></>);
export const IconFileJson = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><path d="M9 12c-1 0-1.5.7-1.5 1.5S7 15 6 15c1 0 1.5.7 1.5 1.5S8 18 9 18" /><path d="M15 12c1 0 1.5.7 1.5 1.5S17 15 18 15c-1 0-1.5.7-1.5 1.5S16 18 15 18" /></>);
export const IconFileStyle = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><path d="M12 12s-3 3.1-3 5a3 3 0 0 0 6 0c0-1.9-3-5-3-5z" /></>);
export const IconFileConfig = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="8" y1="12" x2="16" y2="12" /><circle cx="10" cy="12" r="1" fill="currentColor" stroke="none" /><line x1="8" y1="16" x2="16" y2="16" /><circle cx="14" cy="16" r="1" fill="currentColor" stroke="none" /></>);
export const IconFileTable = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><rect x="7" y="12" width="10" height="6" rx="1" /><line x1="7" y1="15" x2="17" y2="15" /><line x1="10.5" y1="12" x2="10.5" y2="18" /><line x1="14" y1="12" x2="14" y2="18" /></>);
export const IconFileArchive = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="11" y1="10" x2="11" y2="19" /><line x1="13" y1="12" x2="11" y2="12" /><line x1="13" y1="15" x2="11" y2="15" /><line x1="13" y1="18" x2="11" y2="18" /></>);
export const IconFileAudio = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><path d="M10 18a2 2 0 1 1 0-4" /><path d="M12 18V12l5-1v5" /><path d="M15 17a2 2 0 1 0 2-2" /></>);
export const IconFileVideo = createIcon(<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><polygon points="10 12 16 15 10 18 10 12" /></>);
export const IconSave = createIcon(<><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" /><polyline points="17 21 17 13 7 13 7 21" /><polyline points="7 3 7 8 15 8" /></>);
export const IconTool = createIcon(<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />);
export const IconStop = createIcon(<rect x="6" y="6" width="12" height="12" rx="1" />);
export const IconUndo = createIcon(<path d="M9 4 3 10l6 6M3 10h11a7 7 0 0 1 7 7v3" />);
export const IconRefresh = createIcon(<><polyline points="23 4 23 10 17 10" /><polyline points="1 20 1 14 7 14" /><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10" /><path d="M20.49 15a9 9 0 0 1-14.85 3.36L1 14" /></>);
export const IconGitBranch = createIcon(<><line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" /></>);
export const IconFork = createIcon(<><circle cx="12" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><circle cx="18" cy="6" r="3" /><path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" /><path d="M12 12v3" /></>);
export const IconCopy = createIcon(<><rect x="8" y="8" width="12" height="13" rx="2" /><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1h1" /></>);
export const IconGitCommit = createIcon(<><circle cx="12" cy="12" r="3" /><line x1="3" y1="12" x2="9" y2="12" /><line x1="15" y1="12" x2="21" y2="12" /></>);
export const IconGitPush = createIcon(<><path d="M16 16l-4-4-4 4" /><path d="M12 12v9" /><path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" /><polyline points="16 16 12 12 8 16" /></>);
export const IconGitHub = ({ className, ...props }) => (
  <svg {...props} className={className ? `shrink-0 ${className}` : "shrink-0 w-4 h-4"} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 2C6.48 2 2 6.58 2 12.26c0 4.52 2.86 8.36 6.84 9.72.5.1.68-.22.68-.5 0-.24-.01-1.05-.01-1.9-2.78.62-3.37-1.22-3.37-1.22-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.89 1.56 2.34 1.11 2.91.85.09-.66.35-1.11.63-1.37-2.22-.26-4.56-1.14-4.56-5.07 0-1.12.39-2.04 1.03-2.76-.1-.26-.45-1.31.1-2.72 0 0 .84-.28 2.75 1.05A9.32 9.32 0 0 1 12 6.93c.85 0 1.7.12 2.5.34 1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.46.1 2.72.64.72 1.03 1.64 1.03 2.76 0 3.94-2.34 4.8-4.57 5.06.36.32.68.94.68 1.9 0 1.37-.01 2.47-.01 2.81 0 .28.18.6.69.5A10.08 10.08 0 0 0 22 12.26C22 6.58 17.52 2 12 2Z" />
  </svg>
);
export const IconLogoM = ({ className, viewBox = "150 190 220 150", ...props }) => (
  <svg {...props} className={className ? `shrink-0 ${className}` : "shrink-0 w-6 h-6"} viewBox={viewBox} fill="currentColor">
    <path d="M323.961 212.5V307L297.98 322V243.983L258.98 266.5L219.98 243.983V322L194 307V212.5L206.99 205L258.98 235.017L310.971 205L323.961 212.5Z" />
  </svg>
);
export const IconFolder = createIcon(<path d="M3 8V6a2 2 0 0 1 2-2h4l2.5 2.5H19A2.5 2.5 0 0 1 21.5 9v8.5A2.5 2.5 0 0 1 19 20H5.5A2.5 2.5 0 0 1 3 17.5V8Zm0 1.5h18" />);
export const IconFolderPlus = createIcon(<><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /><path d="M12 10.5v6m-3-3h6" /></>);
export const IconFolderMinus = createIcon(<><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /><path d="M9 13.5h6" /></>);
export const IconFolderOpen = createIcon(<><path d="M3 6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v2" /><path d="M2 11h20l-2 8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></>);
export const IconEdit = createIcon(<><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" /></>);
export const IconPackage = createIcon(<><line x1="16.5" y1="9.4" x2="7.5" y2="4.21" /><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" /><polyline points="3.27 6.96 12 12.01 20.73 6.96" /><line x1="12" y1="22.08" x2="12" y2="12" /></>);
export const IconGauge = createIcon(<><path d="m12 14 4-4" /><path d="M3.34 19a10 10 0 1 1 17.32 0" /></>);
export const IconBrain = createIcon(<><path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 1.98-3A2.5 2.5 0 0 1 9.5 2Z" /><path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-1.98-3A2.5 2.5 0 0 0 14.5 2Z" /></>);
