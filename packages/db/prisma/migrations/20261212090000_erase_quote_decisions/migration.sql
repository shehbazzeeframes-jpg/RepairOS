-- Review M5: customer erasure also clears the free text of quote decisions (the signer's name and the decline reason).
-- quote_decisions stays append-only for everything else (no DELETE; UPDATE only on these columns and ip/userAgent).
GRANT UPDATE ("signerName", "reason") ON "quote_decisions" TO repairos_app;
