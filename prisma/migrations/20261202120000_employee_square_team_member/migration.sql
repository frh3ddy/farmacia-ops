-- Link an employee (PIN login) to their Square team member (timecards, payroll). Optional, one employee per team member.
ALTER TABLE "Employee" ADD COLUMN "squareTeamMemberId" TEXT;
CREATE UNIQUE INDEX "Employee_squareTeamMemberId_key" ON "Employee"("squareTeamMemberId");
