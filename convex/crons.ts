import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "recover due background jobs",
  { minutes: 15 },
  internal.maintenance.recoverDue,
  {},
);

crons.interval(
  "probe published upstreams",
  { minutes: 30 },
  internal.quality.runDueProbes,
  {},
);

crons.hourly(
  "hourly maintenance and cleanup",
  { minuteUTC: 45 },
  internal.maintenance.hourlyMaintenance,
  {},
);

crons.daily(
  "prune old quality probes",
  { hourUTC: 3, minuteUTC: 15 },
  internal.quality.pruneOldProbes,
  {},
);

export default crons;
