package com.hsong.liancode.mobile.data

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 桌面端广播名 "Lian code @ HOST" 与手机端过滤必须大小写无关。 */
class ServiceNameTest {

    @Test
    fun `匹配桌面端广播名且大小写无关`() {
        assertTrue(isLianCodeServiceName("Lian code @ DESKTOP-1"))
        assertTrue(isLianCodeServiceName("lian code @ DESKTOP-1"))
        assertTrue(isLianCodeServiceName("  LIAN CODE @ DESKTOP-1  "))
    }

    @Test
    fun `拒绝其他服务与空名`() {
        assertFalse(isLianCodeServiceName("Other Service"))
        assertFalse(isLianCodeServiceName("liancodes"))
        assertFalse(isLianCodeServiceName(""))
    }
}
