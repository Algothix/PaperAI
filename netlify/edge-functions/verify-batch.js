import { handleBatchViaEdge } from "./_lib/edge-proxy.js";

export default async function edgeVerifyBatch(req) {
  return handleBatchViaEdge(
    req,
    "/.netlify/functions/verify-batch",
    "Failed to verify questions."
  );
}

export const config = {
  path: "/api/verify-batch",
};
