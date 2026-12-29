// Reading a receipt after a send: viem's waitForTransactionReceipt follows a
// replacement, so a receipt is only evidence about the transaction we sent
// when its hash matches the one we sent.

/**
 * True when the receipt is for our own transaction and it succeeded, false
 * when our own transaction reverted. Throws when the receipt belongs to a
 * different transaction (a replacement at the same nonce, e.g. an operator
 * cancelling a stuck send from the same wallet): that receipt's outcome says
 * nothing about ours, so the caller must treat it as unknown, never as a
 * success or as proof nothing was sent.
 */
export function receiptSucceeded(hash: `0x${string}`, receipt: { transactionHash: `0x${string}`; status: 'success' | 'reverted' }): boolean {
  // Hashes compare case-insensitively: a checksummed/uppercased spelling of our own hash is still ours.
  if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase())
    throw new Error(`${hash} replaced by ${receipt.transactionHash} (replacement ${receipt.status})`);
  return receipt.status === 'success';
}
