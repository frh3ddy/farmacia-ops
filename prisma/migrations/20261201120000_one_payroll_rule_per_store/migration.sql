-- A store has one payroll rule; upcoming would otherwise show its payroll twice.
-- Partial index: Prisma's schema can't express it (like Expense_occurrence_paid_once).
CREATE UNIQUE INDEX "RecurringExpense_one_payroll_per_location" ON "RecurringExpense"("locationId") WHERE "kind" = 'PAYROLL';
