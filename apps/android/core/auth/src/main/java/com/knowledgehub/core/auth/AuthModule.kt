package com.knowledgehub.core.auth

import com.knowledgehub.core.network.AuthedClient
import com.knowledgehub.core.network.KhApi
import com.knowledgehub.core.network.NetworkFactory
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import okhttp3.OkHttpClient
import okhttp3.logging.HttpLoggingInterceptor
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object AuthModule {
    @Provides
    @Singleton
    fun authInterceptor(session: SessionManager): AuthInterceptor = AuthInterceptor(session)

    @Provides
    @Singleton
    @AuthedClient
    fun authedClient(factory: NetworkFactory, auth: AuthInterceptor): OkHttpClient =
        factory.baseClient()
            .newBuilder()
            .addInterceptor(auth)
            .addInterceptor(
                HttpLoggingInterceptor().apply {
                    level = HttpLoggingInterceptor.Level.BASIC
                    redactHeader("Authorization")
                }
            )
            .build()

    @Provides
    @Singleton
    fun khApi(factory: NetworkFactory, @AuthedClient client: OkHttpClient): KhApi = factory.createApi(client)
}
