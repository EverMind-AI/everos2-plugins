/** Adapters own the protocol. Only infrastructure can open a socket. */
export const Network = {
  http: ["sendHttp"],
  loopback: ["serveNavigation", "serveReview", "postConfirmation"],
};
