import { z } from "zod";

export const MonopolyTransactionSchema = z
  .object({
    id: z.string().min(1),
    amount: z.number().finite(),
    transaction_date: z.string().nullable().optional(),
    posting_date: z.string().nullable().optional(),
    direction: z.enum(["credit", "debit"]),
    description: z.string(),
    currency: z.string().length(3).nullable().optional(),
    balance: z.number().finite().nullable().optional(),
    account: z.string().nullable().optional(),
  })
  .passthrough();

export const MonopolyStatementSchema = z
  .object({
    schema_version: z.number().int().positive(),
    bank: z.string().min(1),
    statement_type: z.enum(["credit", "debit"]),
    period_start: z.string().nullable().optional(),
    period_end: z.string().nullable().optional(),
    transactions: z.array(MonopolyTransactionSchema).min(1),
  })
  .passthrough();

export type MonopolyStatement = z.infer<typeof MonopolyStatementSchema>;

export const MonopolyStatusSchema = z.object({
  enabled: z.boolean(),
  reachable: z.boolean(),
});

export const MonopolyApiResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    statement: MonopolyStatementSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
    choices: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  }),
]);
