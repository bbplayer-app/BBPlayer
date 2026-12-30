// Link the ICU data image directly into read-only memory, without a runtime copy.
asm(".section .rodata.icudt78_dat,\"a\",%progbits\n"
    ".balign 16\n"
    ".global icudt78_dat\n"
    ".hidden icudt78_dat\n"
    "icudt78_dat:\n"
    ".incbin \"" ICU_DATA_FILE "\"\n"
    ".size icudt78_dat, .-icudt78_dat\n"
    ".previous\n");
