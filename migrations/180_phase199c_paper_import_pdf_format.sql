-- migrations/180_phase199c_paper_import_pdf_format.sql
-- Phase 199C: Enable PDF format in paper_import_batches for paper supplier & onboarding PDF catalog uploads.

ALTER TABLE paper_import_batches
    MODIFY COLUMN format ENUM('ODS', 'XLSX', 'CSV', 'PDF') NOT NULL;
