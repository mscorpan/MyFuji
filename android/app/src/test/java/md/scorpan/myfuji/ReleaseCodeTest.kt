package md.scorpan.myfuji

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReleaseCodeTest {
    @Test fun readsWorkflowTag() {
        assertEquals(123, releaseCode("v123"))
    }

    @Test fun acceptsUppercasePrefix() {
        assertEquals(42, releaseCode("V42"))
    }

    @Test fun rejectsIncompleteOrUnrelatedTags() {
        listOf("", "v", "dev.99", "12", "v2-beta", "v1.2").forEach {
            assertNull(it, releaseCode(it))
        }
    }

    @Test fun rejectsInvalidBuildNumbers() {
        listOf("0", "-1", "+1", "2147483648", " 1").forEach {
            assertNull(it, releaseCode("v" + it))
        }
    }
}
