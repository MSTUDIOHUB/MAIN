/// <reference types="vite/client" />

// Choose at build time. A self-hosted relay may also use a private address.
export const isDirectLan = import.meta.env.MODE === "lan";
