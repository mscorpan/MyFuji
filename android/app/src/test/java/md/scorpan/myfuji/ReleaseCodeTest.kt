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

    @Test fun onlyFallsBackOnForbiddenOrLimitedApi() {
        assertEquals(true, needsReleasePage(403))
        assertEquals(true, needsReleasePage(429))
        listOf(200, 401, 404, 500).forEach { assertEquals(false, needsReleasePage(it)) }
    }

    @Test fun acceptsExactReleasePageOnly() {
        val repo = "mscorpan/MyFuji"
        val url = "https://github.com/$repo/releases/tag/v17"
        assertEquals("v17", redirectedTag(repo, url))
        assertNull(redirectedTag(repo, null))
        assertNull(redirectedTag(repo, "$url/other"))
        assertNull(redirectedTag(repo, url.replace("github.com", "example.org")))
        assertNull(redirectedTag("other/repo", url))
    }
}
