# Bulk ingestion postmortem

streaming:true is required for the current bulk loader because quickStart silently drops records larger than 64KB. The sentinel large record is bulk-93c7.
