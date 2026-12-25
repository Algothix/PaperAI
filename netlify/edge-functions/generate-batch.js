import { handleBatchViaEdge } from "./_lib/edge-proxy.js";

export default async function edgeGenerateBatch(req) {
  return handleBatchViaEdge(
    req,
    "/.netlify/functions/generate-batch",
    "Failed to generate questions. Please try again."
  );
}

export const config = {
  path: "/api/generate-batch",
};
