package com.knowledgehub.feature.profile

import androidx.lifecycle.ViewModel
import com.knowledgehub.core.auth.SessionManager
import com.knowledgehub.core.data.NotificationRepository
import com.knowledgehub.core.model.AuthUser
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.StateFlow
import javax.inject.Inject

@HiltViewModel
class ProfileHomeViewModel @Inject constructor(
    session: SessionManager,
    notifications: NotificationRepository,
) : ViewModel() {
    val user: StateFlow<AuthUser?> = session.user
    val unread: StateFlow<Int> = notifications.unread
}
