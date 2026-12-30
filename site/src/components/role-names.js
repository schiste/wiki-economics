/** What a role is for. Editions make up more; those keep their own name. */
export const ROLES = {
  sysop: ["Administrators", "Delete and protect pages, block people"],
  bureaucrat: ["Bureaucrats", "Make people administrators"],
  "interface-admin": ["Interface administrators", "Change the code that every reader runs"],
  checkuser: ["Checkusers", "See technical data to find people with several accounts"],
  suppress: ["Oversighters", "Hide private information even from administrators"],
  patroller: ["Patrollers", "Mark changes by others as checked"],
  autopatrolled: ["Autopatrolled", "Their own changes need no check"],
  rollbacker: ["Rollbackers", "Undo vandalism in one click"],
  editor: ["Editors", "Approve changes before readers see them"],
  reviewer: ["Reviewers", "Approve changes before readers see them"],
  autoreview: ["Autoreviewed", "Their own changes are approved at once"],
  eliminator: ["Eliminators", "Delete pages without being an administrator"],
  extendedmover: ["Page movers", "Rename pages without leaving a trace"],
  filemover: ["File movers", "Rename files"],
  templateeditor: ["Template editors", "Change protected templates"],
  accountcreator: ["Account creators", "Make accounts for others"],
  abusefilter: ["Filter editors", "Write the rules that stop vandalism"],
  "abusefilter-helper": ["Filter helpers", "Read hidden filter rules"],
  arbcom: ["Arbitrators", "Decide the hardest disputes"],
  "ipblock-exempt": ["Block exempt", "Can edit from blocked networks"],
  massmessage_sender: ["Message senders", "Send one message to many people"],
  "massmessage-sender": ["Message senders", "Send one message to many people"],
  import: ["Importers", "Copy pages from other wikis"],
  transwiki: ["Transwiki importers", "Copy pages from other wikis"],
  "temporary-account-viewer": ["Temporary account viewers", "See the network address behind a temporary account"],
  "event-organizer": ["Event organisers", "Run events on the wiki"],
  bot: ["Bots", "Programs that edit by themselves"],
};

export const roleName = role => ROLES[role]?.[0] ?? role;
export const roleText = role => ROLES[role]?.[1] ?? "A role of this edition";
