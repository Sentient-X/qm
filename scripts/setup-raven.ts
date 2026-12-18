import { provision } from "../src/surfaces/raven/provision.ts";

await provision(process.env);
console.log("Configured Raven, personal ERP and Google Workspace for the requested tenant.");
